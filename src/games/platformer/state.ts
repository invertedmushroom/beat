import { findLevel } from './levels';
import type { PlatformerLevel } from './levelSchema';
import type { EngineSnapshot } from '../../engine/protocol';

export type RiderState = {
  playerId: string; move: number; lastGroundTick: number; jumpUntil: number;
  support: string; checkpoint: string;
};
export type PlatformerState = {
  levelId: string; switches: Record<string, number>; riders: RiderState[]; finishedTick: number | null;
};

function record(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}
function tick(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= -10;
}
function isRider(raw: unknown, level: PlatformerLevel): boolean {
  if (!record(raw) || typeof raw.playerId !== 'string' || typeof raw.move !== 'number') return false;
  return Math.abs(raw.move) <= 1 && tick(raw.lastGroundTick) && tick(raw.jumpUntil)
    && (raw.support === '' || level.movingPlatforms.some(p => p.id === raw.support))
    && (raw.checkpoint === '' || level.checkpoints.some(p => p.id === raw.checkpoint));
}
export function isPlatformerState(raw: unknown): raw is PlatformerState {
  if (!record(raw) || !record(raw.switches)) return false;
  const level = findLevel(raw.levelId);
  if (!level || !Array.isArray(raw.riders) || raw.riders.length > 2 || !raw.riders.every(r => isRider(r, level))) return false;
  return (raw.finishedTick === null || tick(raw.finishedTick) && raw.finishedTick >= 0)
    && Object.entries(raw.switches).every(([id, n]) => level.switches.some(s => s.id === id) && tick(n) && n >= 0);
}

export function isPlatformerFrame(snapshot: Pick<EngineSnapshot, 'tick' | 'match' | 'players' | 'gameState'>) {
  const state = snapshot.gameState;
  if (!isPlatformerState(state) || state.riders.length !== snapshot.players.length) return false;
  if (snapshot.match.finished !== (state.finishedTick !== null) || (state.finishedTick ?? 0) > snapshot.tick) return false;
  const riderIds = new Set(state.riders.map(r => r.playerId));
  return riderIds.size === state.riders.length && snapshot.players.every(p => riderIds.delete(p.playerId))
    && Object.values(state.switches).every(t => t <= snapshot.tick);
}
