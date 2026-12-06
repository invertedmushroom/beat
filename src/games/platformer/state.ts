import type { PressStates } from './springPress';
import { findLevel } from './levels';
import type { PlatformerLevel } from './levelSchema';
import type { EngineSnapshot } from '../../engine/protocol';

export type CrateState = { x: number; y: number; vx: number; vy: number; heldBy?: string };
export type CrateStates = Record<string, CrateState>;
export type TetherState = {
  kind: 'crate' | 'anchor' | 'miss';
  targetId?: string;
  x: number;
  y: number;
  untilTick: number;
};

export type RiderState = {
  playerId: string; move: number; lastGroundTick: number; jumpUntil: number;
  support: string; checkpoint: string;
  airJumpsLeft?: number;
  wallDir?: -1 | 0 | 1;
  wallTouchUntil?: number;
  wallJumpLockUntil?: number;
  wallJumpVx?: number;
  dropThroughUntil?: number;
  downHeld?: boolean;
  boostUntil?: number;
  featherUntil?: number;
  aimingTether?: boolean;
  tetherCooldownUntil?: number;
  heldCrate?: string;
  tether?: TetherState;
};
export type PlatformerState = {
  presses?: PressStates;
  crates?: CrateStates;
  pickups?: Record<string, number>;
  levelId: string; switches: Record<string, number>; riders: RiderState[]; finishedTick: number | null;
};

function record(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}
function tick(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= -10;
}
function optTick(n: unknown): boolean {
  return n === undefined || tick(n);
}
function validTether(raw: unknown, level: PlatformerLevel): boolean {
  if (raw === undefined) return true;
  if (!record(raw)) return false;
  if (raw.kind !== 'crate' && raw.kind !== 'anchor' && raw.kind !== 'miss') return false;
  if (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || Math.abs(raw.x) > level.worldBounds.width / 2) return false;
  if (typeof raw.y !== 'number' || !Number.isFinite(raw.y) || Math.abs(raw.y) > level.worldBounds.height / 2) return false;
  if (!tick(raw.untilTick) || raw.untilTick < 0) return false;
  if (raw.kind === 'crate') return typeof raw.targetId === 'string' && (level.crates ?? []).some(c => c.id === raw.targetId);
  if (raw.kind === 'anchor') return typeof raw.targetId === 'string' && (level.anchors ?? []).some(a => a.id === raw.targetId);
  return raw.targetId === undefined;
}
function isRider(raw: unknown, level: PlatformerLevel): boolean {
  if (!record(raw) || typeof raw.playerId !== 'string' || typeof raw.move !== 'number') return false;
  const validOptional =
    (raw.airJumpsLeft === undefined || (typeof raw.airJumpsLeft === 'number' && Number.isSafeInteger(raw.airJumpsLeft) && raw.airJumpsLeft >= 0 && raw.airJumpsLeft <= 4))
    && (raw.wallDir === undefined || raw.wallDir === -1 || raw.wallDir === 0 || raw.wallDir === 1)
    && optTick(raw.wallTouchUntil)
    && optTick(raw.wallJumpLockUntil)
    && (raw.wallJumpVx === undefined || (typeof raw.wallJumpVx === 'number' && Number.isFinite(raw.wallJumpVx) && Math.abs(raw.wallJumpVx) <= 30))
    && optTick(raw.dropThroughUntil)
    && (raw.downHeld === undefined || typeof raw.downHeld === 'boolean')
    && optTick(raw.boostUntil)
    && optTick(raw.featherUntil)
    && (raw.aimingTether === undefined || typeof raw.aimingTether === 'boolean')
    && optTick(raw.tetherCooldownUntil)
    && (raw.heldCrate === undefined || (typeof raw.heldCrate === 'string' && (level.crates ?? []).some(c => c.id === raw.heldCrate)))
    && validTether(raw.tether, level);
  return validOptional && Math.abs(raw.move) <= 1 && tick(raw.lastGroundTick) && tick(raw.jumpUntil)
    && (raw.support === '' || level.movingPlatforms.some(p => p.id === raw.support))
    && (raw.checkpoint === '' || level.checkpoints.some(p => p.id === raw.checkpoint));
}
function validCrates(raw: unknown, level: PlatformerLevel) {
  const crates = level.crates ?? [];
  if (raw === undefined) return crates.length === 0;
  if (!record(raw) || Object.keys(raw).length !== crates.length) return false;
  return crates.every(crate => {
    const c = raw[crate.id];
    return record(c)
      && typeof c.x === 'number' && Number.isFinite(c.x) && Math.abs(c.x) <= level.worldBounds.width / 2 + 1
      && typeof c.y === 'number' && Number.isFinite(c.y) && Math.abs(c.y) <= level.worldBounds.height / 2 + 1
      && typeof c.vx === 'number' && Number.isFinite(c.vx)
      && typeof c.vy === 'number' && Number.isFinite(c.vy)
      && (c.heldBy === undefined || typeof c.heldBy === 'string');
  });
}
function validPresses(raw: unknown, level: PlatformerLevel) {
  const presses = level.presses;
  if (raw === undefined) return presses.length === 0;
  if (!record(raw) || Object.keys(raw).length !== presses.length) return false;
  return presses.every(press => {
    const motion = raw[press.id];
    return record(motion) && typeof motion.y === 'number' && Math.abs(motion.y) <= level.worldBounds.height / 2
      && typeof motion.vy === 'number' && Number.isFinite(motion.vy);
  });
}
function validPickups(raw: unknown, level: PlatformerLevel) {
  if (raw === undefined) return true;
  if (!record(raw)) return false;
  const specs = level.pickups ?? [];
  return Object.entries(raw).every(([id, n]) => specs.some(p => p.id === id) && tick(n) && n >= 0);
}
function validFinish(t: unknown) {
  return t === null || (tick(t) && t >= 0);
}

export function isPlatformerState(raw: unknown): raw is PlatformerState {
  if (!record(raw) || !record(raw.switches)) return false;
  const level = findLevel(raw.levelId);
  if (!level || !Array.isArray(raw.riders) || raw.riders.length > 2 || !raw.riders.every(r => isRider(r, level))) return false;
  return validPresses(raw.presses, level) && validCrates(raw.crates, level) && validPickups(raw.pickups, level) && validFinish(raw.finishedTick)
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
