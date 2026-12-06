import type { GameFrameSampling } from '../games/types';
import { createArenaClassicSetup, createGameClientModule } from '../games/registry';
import { interpolateSnapshots, sameScene } from '../render/frameInterpolation';
import type { EngineSnapshot } from '../engine/protocol';
import { SnapshotDecoder } from '../net/snapshotCodec';
import { replayTickRate, replayWorldBounds, type ReplayClip, type ReplayDiagnostics } from './archive';

export type PredictionGhost = { playerId: string; x: number; y: number };
export type ReplayView = { snapshot: EngineSnapshot; visualTick: number; positionMs: number; durationMs: number; playing: boolean; speed: number; diagnostics?: ReplayDiagnostics; predictionGhost?: PredictionGhost };

/** Visual playback only: checkpoints restore the decoder, never the live engine. */
export class ReplayPlayer {
  private positionMs = 0;
  private playing = false;
  private speed = 1;
  private lastNow?: number;
  private decoder: SnapshotDecoder;
  private decodedIndex = -1;
  private readonly recent = new Map<number, EngineSnapshot>();
  private readonly checkpoints: number[];

  private readonly sampling: GameFrameSampling;

  constructor(readonly clip: ReplayClip, sampling?: GameFrameSampling) {
    this.sampling = sampling ?? createGameClientModule(clip.metadata.setup ?? createArenaClassicSetup(clip.metadata.ruleset));
    this.decoder = this.createDecoder();
    this.checkpoints = clip.frames.flatMap((frame, index) => frame.keyframe ? [index] : []);
  }

  private createDecoder(): SnapshotDecoder {
    const { metadata } = this.clip;
    return new SnapshotDecoder(replayWorldBounds(metadata), 0, undefined, metadata.setup?.gameId, metadata.setup?.version);
  }

  seek(positionMs: number): void {
    if (!Number.isFinite(positionMs)) return;
    this.positionMs = Math.max(0, Math.min(this.clip.durationMs, positionMs));
    this.lastNow = undefined;
  }
  step(direction: -1 | 1): void {
    const index = lowerFrame(this.clip, this.positionMs);
    const destination = direction > 0 ? Math.min(index + 1, this.clip.frames.length - 1)
      : this.positionMs > frameTimeMs(this.clip, index) ? index : Math.max(0, index - 1);
    this.setPlaying(false);
    this.seek(frameTimeMs(this.clip, destination));
  }
  setPlaying(playing: boolean): void {
    if (playing && this.positionMs >= this.clip.durationMs) this.seek(0);
    this.playing = playing;
    this.lastNow = undefined;
  }
  setSpeed(speed: number): void {
    if (![0.5, 1, 2].includes(speed)) return;
    this.speed = speed;
    this.lastNow = undefined;
  }

  frame(nowMs: number): ReplayView {
    if (this.playing && this.lastNow !== undefined) this.positionMs = Math.min(this.clip.durationMs, this.positionMs + Math.max(0, nowMs - this.lastNow) * this.speed);
    this.lastNow = nowMs;
    if (this.positionMs >= this.clip.durationMs) this.playing = false;
    const targetTick = this.clip.frames[0].tick + this.positionMs / 1000 * replayTickRate(this.clip.metadata);
    const index = lowerFrame(this.clip, this.positionMs);
    const nextIndex = Math.min(index + 1, this.clip.frames.length - 1);
    if (!this.recent.has(index) && (index <= this.decodedIndex || index - this.decodedIndex > 60)) {
      let checkpoint = 0;
      for (const candidate of this.checkpoints) { if (candidate > index) break; checkpoint = candidate; }
      this.decoder = this.createDecoder();
      this.decodedIndex = checkpoint - 1;
      this.recent.clear();
    }
    while (this.decodedIndex < nextIndex) {
      const record = this.clip.frames[++this.decodedIndex];
      let decoded: EngineSnapshot | undefined;
      for (const packet of record.packets) decoded = this.decoder.receive(packet.buffer as ArrayBuffer, 0).snapshot ?? decoded;
      if (!decoded) throw new Error('Replay baseline chain is incomplete');
      this.recent.set(this.decodedIndex, decoded);
      while (this.recent.size > 2) this.recent.delete(this.recent.keys().next().value!);
    }
    const before = this.recent.get(index)!, after = this.recent.get(nextIndex)!;
    const continuous = after.tick > before.tick && sameScene(before, after, this.sampling);
    const alpha = continuous ? Math.max(0, Math.min(1, (targetTick - before.tick) / (after.tick - before.tick))) : 0;
    const predictionGhost = this.ghost(before, after, index, nextIndex, alpha);
    return {
      snapshot: interpolateSnapshots(before, after, alpha, this.sampling),
      visualTick: before.tick + alpha * (after.tick - before.tick),
      positionMs: this.positionMs, durationMs: this.clip.durationMs, playing: this.playing, speed: this.speed,
      diagnostics: this.clip.frames[index].diagnostics, predictionGhost,
    };
  }

  private ghost(before: EngineSnapshot, after: EngineSnapshot, index: number, nextIndex: number, alpha: number): PredictionGhost | undefined {
    const playerId = this.clip.metadata.localPlayerId;
    const player = before.players.find((entry) => entry.playerId === playerId);
    const predicted = this.clip.frames[index].diagnostics?.predictedPosition;
    if (!playerId || !player?.alive || !predicted) return undefined;
    if (alpha === 0) return { playerId, ...predicted };
    const nextPlayer = after.players.find((entry) => entry.playerId === playerId);
    const next = this.clip.frames[nextIndex].diagnostics?.predictedPosition;
    if (!next || !nextPlayer?.alive || nextPlayer.respawnTick !== player.respawnTick) return undefined;
    return { playerId, x: predicted.x + (next.x - predicted.x) * alpha, y: predicted.y + (next.y - predicted.y) * alpha };
  }
}

function frameTimeMs(clip: ReplayClip, index: number): number {
  return (clip.frames[index].tick - clip.frames[0].tick) / replayTickRate(clip.metadata) * 1000;
}
function lowerFrame(clip: ReplayClip, positionMs: number): number {
  let low = 0, high = clip.frames.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (frameTimeMs(clip, middle) <= positionMs) low = middle;
    else high = middle - 1;
  }
  return low;
}
