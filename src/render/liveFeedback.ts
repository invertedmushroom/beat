import type { EngineSnapshot } from '../engine/protocol';
import type { FeedbackCue, GameClientModule } from '../games/types';

/** Consume authoritative live snapshots once. A fresh viewer starts at the current tick. */
export class LiveFeedback {
  constructor(private readonly cues: GameClientModule['feedback'], private lastTick?: number) {}

  reset(): void { this.lastTick = undefined; }

  take(snapshot: Pick<EngineSnapshot, 'tick' | 'events'>): FeedbackCue[] {
    const previous = this.lastTick;
    if (previous !== undefined && snapshot.tick <= previous) return [];
    this.lastTick = snapshot.tick;
    if (previous === undefined || !this.cues) return [];
    const result: FeedbackCue[] = [];
    for (const event of snapshot.events ?? []) {
      if (event.tick > previous && event.tick <= snapshot.tick && Object.hasOwn(this.cues, event.kind)) {
        result.push(this.cues[event.kind]);
      }
    }
    return result;
  }
}
