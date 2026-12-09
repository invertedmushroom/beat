import type RAPIER from '@dimforge/rapier2d-compat';
import type { SeededRng } from '../engine/prng';
import type { EngineCheckpoint, EngineSnapshot, PlayerAimMode, PlayerInput, PlayerMovementMode, PlayerSnapshot, PlayerSpawn, ObjectiveSnapshot } from '../engine/protocol';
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
  readonly description?: string;
  readonly controlModes?: { movement: PlayerMovementMode; aim: PlayerAimMode };
  readonly version: number;
  readonly tickRate: number;
  readonly maxPlayers: number;
  readonly worldBounds: WorldBounds;
  readonly camera: GameCameraSpec;
  /** Optional complete setups for the lobby. The first choice is the default. */
  readonly setupPicker?: {
    readonly label: string;
    readonly choices: ReadonlyArray<{ id: string; label: string; config: TConfig }>;
  };
  createDefaultConfig(): TConfig;
  validateConfig(raw: unknown): TConfig;
  isSnapshotState?(snapshot: Pick<EngineSnapshot, 'tick' | 'match' | 'players' | 'gameState'>): boolean;
  resolveWorldBounds(config: TConfig): WorldBounds;
  resolveTickRate?(config: TConfig): number;
  resolveMaxPlayers?(config: TConfig): number;
}

export interface GameInitContext<TConfig = unknown> {
  readonly rapier: typeof RAPIER;
  readonly world: RAPIER.World;
  notice(message: string): void;
  readonly colliders: ColliderRegistry;
  readonly rng: SeededRng;
  readonly config: TConfig;
  readonly tickRate: number;
}

/** One match. Input commands arrive in order, including multiple edge events between ticks. */
export interface GameSimulation {
  addPlayer(player: PlayerSpawn): void;
  removePlayer(playerId: string): void;
  submitInput(playerId: string, input: PlayerInput): void;
  beforePhysics?(): void;
  step(events: GameRapierEvents): void;
  readSnapshot(): EngineSnapshot;
  exportCheckpoint?(): EngineCheckpoint;
  setPlayerLatency?(playerId: string, rttMs: number): void;
  resetObjectives?(): void;
  clearTrace?(): void;
}

export interface GameModule<TConfig = unknown> extends GameDescriptor<TConfig> {
  init(ctx: GameInitContext<TConfig>): GameSimulation;
  restoreCheckpoint(ctx: GameInitContext<TConfig>, checkpoint: EngineCheckpoint, localPlayerId?: string): GameSimulation;
}

export interface GameRenderOptions {
  readonly localPlayerId?: string;
  readonly aimGhost?: Vec2;
  readonly predictionGhost?: { readonly playerId: string; readonly x: number; readonly y: number };
  /** Effective remote interpolation tick on smoothed network clients; omitted in solo/host/replay. */
  readonly renderTick?: number;
  /** Continuous fractional display tick for smooth analytic motion (ferries, particles) between simulation ticks. */
  readonly visualTick?: number;
}

export type PredictionDiagnostics = {
  errorEwma: number;
  errorMax: number;
  snapCorrections: number;
  objectRollbacks: number;
  objectSnapCorrections: number;
  aligned?: { tick: number; x: number; y: number };
};

export interface ObjectPredictionFrame {
  authoritative: EngineSnapshot;
  players: readonly PlayerSnapshot[];
  localPlayerId?: string;
  pendingInputs: readonly PlayerInput[];
  dtSeconds: number;
  renderTick: number;
}

/** Optional per-game client movement/physics predictor consumed by SnapshotSmoother. */
export interface ClientPredictor {
  readonly ready?: Promise<void>;
  readonly aimFollowsFacing?: boolean;
  observeSnapshot?(snapshot: EngineSnapshot, previous: EngineSnapshot | undefined, localPlayerId?: string): void;
  resetLocalPlayer?(): void;
  sampleObjects?(frame: ObjectPredictionFrame): Pick<EngineSnapshot, 'physicsBodies' | 'objectives'>;
  diagnostics?(): PredictionDiagnostics;
  predictLocalPlayer?(
    authoritative: PlayerSnapshot,
    pendingInputs: readonly PlayerInput[],
    dtSeconds: number,
    snapshot: EngineSnapshot,
  ): Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'aimDx' | 'aimDy' | 'facingDx' | 'facingDy'>;
  predictRemotePlayer?(
    player: PlayerSnapshot,
    extrapolateSeconds: number,
  ): Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy'>;
  destroy(): void;
}

export interface FeedbackCue {
  readonly sound?: 'sweep' | 'impact' | 'noise' | 'chime';
  readonly haptic?: 'light' | 'heavy' | 'goal';
  readonly hitStopMs?: number;
}

/** Pure presentation rules shared by live frames and archive playback. */
export interface GameFrameSampling {
  sceneForSnapshot?(snapshot: EngineSnapshot): { id: string; worldBounds: WorldBounds } | undefined;
  /** Blend toward the other sample while preserving discrete fields and membership from base. */
  interpolateState?(base: EngineSnapshot['gameState'], other: EngineSnapshot['gameState'], towardOther: number): EngineSnapshot['gameState'];
  objectiveReset?(older: ObjectiveSnapshot, newer: ObjectiveSnapshot, elapsedTicks: number): boolean;
}

export interface GameSkillSlot {
  readonly name: string;
  readonly color: string;
  readonly cooldownTicks?: number;
}

type SurfaceNavAction = 'walk' | 'drop' | 'oneWayDrop' | 'jump' | 'doubleJump' | 'bouncePad';

export type AirTapWaypoint = Readonly<Vec2> & {
  readonly action: 'jumpToAir';
  readonly takeoff: Vec2;
  /** Maximum horizontal travel per input tick, used to settle at the requested column. */
  readonly stride: number;
};

/** Start steering onto this landing when the rising rider reaches steerAtY (world y increases downward). */
export type LedgeJumpWaypoint = Readonly<Vec2> & {
  readonly action: 'jumpToLedge';
  readonly steerAtY: number;
  readonly stride: number;
};

export type GameNavWaypoint = AirTapWaypoint | LedgeJumpWaypoint | (Readonly<Vec2> & { readonly action: SurfaceNavAction });
export type GameNavAction = GameNavWaypoint['action'];
export type WalkWaypoint = Readonly<Vec2> & { readonly action: 'walk' };
/** Resolve the walk using the rider's actual touchdown and the snapshot at that tick. */
export type LandingWalkPlanner = (from: Pick<PlayerSnapshot, 'x' | 'y' | 'playerId'>, snapshot: EngineSnapshot) => WalkWaypoint | undefined;

export type GameSpeechTone = 'player' | 'quick' | 'npc' | 'boss' | 'system';

export interface GameSpeechBubble {
  /** Stable id for deduplication (e.g. `encounter:<id>:<beatIndex>` or `chat:<messageId>`). */
  readonly id: string;
  /** Actor id or peerId to anchor above; falls back to `worldPos` if absent. */
  readonly speakerId?: string;
  readonly speakerName?: string;
  readonly text: string;
  readonly tone?: GameSpeechTone;
  /** Optional explicit world position when the speaker isn't a tracked actor. */
  readonly worldPos?: Vec2;
  /** Normalized opacity/fade (0..1), defaults to 1. */
  readonly alpha?: number;
  /** When true, scripted encounter lines may be mirrored into local chat history. */
  readonly logToChat?: boolean;
}

/** Client-side presentation. Load physics worlds lazily. */
export interface GameClientModule extends GameFrameSampling {
  readonly id: string;
  readonly version: number;
  readonly camera: GameCameraSpec;
  readonly worldBounds: WorldBounds;
  readonly pickRadius?: number;
  readonly skillSlots?: ReadonlyArray<GameSkillSlot | undefined>;
  readonly feedback?: Readonly<Record<string, FeedbackCue>>;
  planNavPath?(from: Vec2 & { playerId?: string }, to: Vec2, snapshot: EngineSnapshot): readonly GameNavWaypoint[] | undefined;
  prepareLandingWalk?(landing: LedgeJumpWaypoint, tap: Vec2, snapshot: EngineSnapshot): LandingWalkPlanner | undefined;
  /** Optional game-specific world anchor above a speaker (boss, NPC, ferry-aligned rider, trigger). */
  resolveActorAnchor?(actorId: string, snapshot: EngineSnapshot, options: GameRenderOptions): Vec2 | undefined;
  /** Optional active in-world speech bubbles for the current snapshot/frame (replays scrub cleanly). */
  speechBubblesForSnapshot?(snapshot: EngineSnapshot, options: GameRenderOptions): readonly GameSpeechBubble[];
  render(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot | undefined, options: GameRenderOptions): void;
  createClientPredictor?(): ClientPredictor | Promise<ClientPredictor>;
}
