import type { GamePresentationEvent } from './types';

// Snapshots can skip ticks. Retain a short, bounded history for live clients.
export class RecentPresentationEvents {
  private entries: GamePresentationEvent[];
  private lastId: number;

  constructor(restored: readonly GamePresentationEvent[] = []) {
    this.entries = restored.slice(-32);
    this.lastId = this.entries.at(-1)?.id ?? -1;
  }

  emit(tick: number, kind: string, x: number, y: number, actorId?: string): void {
    this.lastId = Math.max(tick * 64, this.lastId + 1);
    this.entries.push({ id: this.lastId, tick, kind, x, y, actorId });
    if (this.entries.length > 32) this.entries.shift();
  }

  at(tick: number): GamePresentationEvent[] {
    return this.entries.filter(e => e.tick <= tick && tick - e.tick <= 12);
  }

  clear(): void { this.entries = []; }
}
