import type { GameSetup } from '../games/types';
import type { EngineCheckpoint, EngineCommand, EngineEvent, EngineSnapshot, EngineTickTiming, PlayerInput, PlayerSpawn, Ruleset } from './protocol';

type SnapshotListener = (snapshot: EngineSnapshot) => void;
type NoticeListener = (message: string) => void;

export class EngineClient {
  private readonly worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  private destroyed = false;
  private readonly snapshotListeners = new Set<SnapshotListener>();
  private readonly noticeListeners = new Set<NoticeListener>();
  private timing?: EngineTickTiming;
  private readonly timingListeners = new Set<(timing: EngineTickTiming) => void>();
  private readyResolver?: () => void;
  private readyRejecter?: (error: Error) => void;
  private readonly checkpointWaiters: Array<{ resolve: (checkpoint: EngineCheckpoint) => void; reject: (error: Error) => void }> = [];
  private readyPromise = new Promise<void>((resolve, reject) => {
    this.readyResolver = resolve;
    this.readyRejecter = reject;
  });

  constructor() {
    this.worker.addEventListener('message', (event: MessageEvent<EngineEvent>) => {
      this.handleEvent(event.data);
    });
  }

  init(config: Ruleset | GameSetup, seed = 1): Promise<void> {
    this.timing = undefined;
    this.post('gameId' in config ? { type: 'init', setup: config, seed } : { type: 'init', ruleset: config, seed });
    return this.readyPromise;
  }

  restoreCheckpoint(checkpoint: EngineCheckpoint, localPlayerId?: string): Promise<void> {
    this.timing = undefined;
    this.post({ type: 'restore-checkpoint', checkpoint, localPlayerId });
    return this.readyPromise;
  }

  exportCheckpoint(): Promise<EngineCheckpoint> {
    if (this.destroyed) return Promise.reject(new Error('Engine destroyed'));
    return new Promise<EngineCheckpoint>((resolve, reject) => {
      this.post({ type: 'export-checkpoint' });
      this.checkpointWaiters.push({ resolve, reject });
    });
  }

  tickTiming(): EngineTickTiming | undefined {
    return this.timing;
  }

  onTiming(listener: (timing: EngineTickTiming) => void): () => void {
    this.timingListeners.add(listener);
    return () => { this.timingListeners.delete(listener); };
  }

  addPlayer(player: PlayerSpawn): void {
    this.post({ type: 'add-player', player });
  }

  removePlayer(playerId: string): void {
    this.post({ type: 'remove-player', playerId });
  }

  submitInput(playerId: string, input: PlayerInput): void {
    this.post({ type: 'input', playerId, input });
  }

  setPlayerLatency(playerId: string, rttMs: number): void {
    this.post({ type: 'set-player-latency', playerId, rttMs });
  }

  setPaused(paused: boolean): void {
    this.post({ type: 'set-paused', paused });
  }

  resetObjectives(): void {
    this.post({ type: 'reset-objectives' });
  }

  clearTrace(): void {
    this.post({ type: 'clear-trace' });
  }

  onSnapshot(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  onNotice(listener: NoticeListener): () => void {
    this.noticeListeners.add(listener);
    return () => this.noticeListeners.delete(listener);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.timingListeners.clear();
    while (this.checkpointWaiters.length > 0) {
      this.checkpointWaiters.shift()?.reject(new Error('Engine destroyed'));
    }
    this.post({ type: 'stop' });
    this.worker.terminate();
  }

  private handleEvent(event: EngineEvent): void {
    if (event.type === 'checkpoint-error') {
      this.checkpointWaiters.shift()?.reject(new Error(event.message));
      return;
    }
    if (event.type === 'checkpoint') {
      const waiter = this.checkpointWaiters.shift();
      waiter?.resolve(event.checkpoint);
      return;
    }
    if (event.type === 'timing') {
      this.timing = event.timing;
      for (const listener of this.timingListeners) listener(event.timing);
      return;
    }
    if (event.type === 'ready') {
      this.readyResolver?.();
      this.readyResolver = undefined;
      this.readyRejecter = undefined;
      return;
    }
    if (event.type === 'snapshot') {
      for (const listener of this.snapshotListeners) {
        listener(event.snapshot);
      }
      return;
    }
    if (event.type === 'error') {
      this.readyRejecter?.(new Error(event.message));
      this.readyRejecter = undefined;
    }
    if (event.type === 'notice' || event.type === 'error') {
      for (const listener of this.noticeListeners) {
        listener(event.message);
      }
    }
  }

  private post(command: EngineCommand): void {
    this.worker.postMessage(command);
  }
}
