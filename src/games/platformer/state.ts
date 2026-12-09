import type { PressStates } from './springPress';
import { isValidEncounterId } from './encounters';
import { findLevel } from './levels';
import type { PlatformerLevel } from './levelSchema';
import type { EngineSnapshot } from '../../engine/protocol';

export type CrateState = { x: number; y: number; vx: number; vy: number; heldBy?: string; respawnAt?: number };
export type CrateStates = Record<string, CrateState>;
export type NpcState = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  facing: -1 | 1;
  stunUntil?: number;
  heldBy?: string;
  chargeTicks?: number;
  cooldownUntil?: number;
  aimDx?: number;
  aimDy?: number;
};
export type NpcStates = Record<string, NpcState>;
export type BoltState = {
  id: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  expiresAt: number;
};
export type TetherState = {
  kind: 'crate' | 'npc' | 'anchor' | 'miss';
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
  heldNpc?: string;
  tether?: TetherState;
};
export type BossActionState =
  | 'dormant'
  | 'intro'
  | 'patrol'
  | 'telegraph'
  | 'leap'
  | 'slam'
  | 'volley'
  | 'charge'
  | 'vulnerable'
  | 'hurt'
  | 'defeated';
export type BossState = {
  x: number;
  y: number;
  vx: number;
  vy: number;
  facing: -1 | 1;
  hp: number;
  maxHp: number;
  phase: 1 | 2 | 3;
  state: BossActionState;
  stateUntil: number;
  invulnUntil?: number;
  attackIndex: number;
  aimDx?: number;
  aimDy?: number;
  targetX?: number;
};
export type PlatformerState = {
  presses?: PressStates;
  crates?: CrateStates;
  npcs?: NpcStates;
  boss?: BossState;
  bolts?: BoltState[];
  pickups?: Record<string, number>;
  broken?: Record<string, number>;
  encounters?: Record<string, number>;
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
  if (raw.kind !== 'crate' && raw.kind !== 'npc' && raw.kind !== 'anchor' && raw.kind !== 'miss') return false;
  if (typeof raw.x !== 'number' || !Number.isFinite(raw.x) || Math.abs(raw.x) > level.worldBounds.width / 2 + 1) return false;
  if (typeof raw.y !== 'number' || !Number.isFinite(raw.y) || Math.abs(raw.y) > level.worldBounds.height / 2 + 1) return false;
  if (!tick(raw.untilTick) || raw.untilTick < 0) return false;
  if (raw.kind === 'crate') return typeof raw.targetId === 'string' && (level.crates ?? []).some(c => c.id === raw.targetId);
  if (raw.kind === 'npc') return typeof raw.targetId === 'string' && (level.npcs ?? []).some(n => n.id === raw.targetId);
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
    && (raw.heldNpc === undefined || (typeof raw.heldNpc === 'string' && (level.npcs ?? []).some(n => n.id === raw.heldNpc)))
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
      && (c.heldBy === undefined || typeof c.heldBy === 'string')
      && (c.respawnAt === undefined || (tick(c.respawnAt) && c.respawnAt >= 0));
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
function validBroken(raw: unknown, level: PlatformerLevel) {
  if (raw === undefined) return true;
  if (!record(raw)) return false;
  const specs = level.breakables ?? [];
  return Object.entries(raw).every(([id, n]) => specs.some(b => b.id === id) && tick(n) && n >= 0);
}
function validEncounters(raw: unknown, level: PlatformerLevel) {
  if (raw === undefined) return true;
  if (!record(raw)) return false;
  return Object.entries(raw).every(([id, n]) => isValidEncounterId(level, id) && tick(n) && n >= 0);
}
function validNpcs(raw: unknown, level: PlatformerLevel) {
  const npcs = level.npcs ?? [];
  if (raw === undefined) return npcs.length === 0;
  if (!record(raw) || Object.keys(raw).length !== npcs.length) return false;
  return npcs.every(spec => {
    const n = raw[spec.id];
    return record(n)
      && typeof n.x === 'number' && Number.isFinite(n.x) && Math.abs(n.x) <= level.worldBounds.width / 2 + 1
      && typeof n.y === 'number' && Number.isFinite(n.y) && Math.abs(n.y) <= level.worldBounds.height / 2 + 1
      && typeof n.vx === 'number' && Number.isFinite(n.vx)
      && typeof n.vy === 'number' && Number.isFinite(n.vy)
      && (n.facing === -1 || n.facing === 1)
      && optTick(n.stunUntil)
      && (n.heldBy === undefined || typeof n.heldBy === 'string')
      && (n.chargeTicks === undefined || (typeof n.chargeTicks === 'number' && Number.isSafeInteger(n.chargeTicks) && n.chargeTicks >= 0 && n.chargeTicks <= 60))
      && optTick(n.cooldownUntil)
      && (n.aimDx === undefined || (typeof n.aimDx === 'number' && Number.isFinite(n.aimDx)))
      && (n.aimDy === undefined || (typeof n.aimDy === 'number' && Number.isFinite(n.aimDy)));
  });
}
const BOSS_STATES = new Set<string>([
  'dormant', 'intro', 'patrol', 'telegraph', 'leap', 'slam', 'volley', 'charge', 'vulnerable', 'hurt', 'defeated',
]);
function validBoss(raw: unknown, level: PlatformerLevel) {
  if (!level.boss) return raw === undefined;
  if (!record(raw)) return false;
  return typeof raw.x === 'number' && Number.isFinite(raw.x) && Math.abs(raw.x) <= level.worldBounds.width / 2 + 1
    && typeof raw.y === 'number' && Number.isFinite(raw.y) && Math.abs(raw.y) <= level.worldBounds.height / 2 + 1
    && typeof raw.vx === 'number' && Number.isFinite(raw.vx)
    && typeof raw.vy === 'number' && Number.isFinite(raw.vy)
    && (raw.facing === -1 || raw.facing === 1)
    && typeof raw.hp === 'number' && Number.isSafeInteger(raw.hp) && raw.hp >= 0 && raw.hp <= level.boss.maxHp
    && raw.maxHp === level.boss.maxHp
    && (raw.phase === 1 || raw.phase === 2 || raw.phase === 3)
    && typeof raw.state === 'string' && BOSS_STATES.has(raw.state)
    && tick(raw.stateUntil)
    && optTick(raw.invulnUntil)
    && typeof raw.attackIndex === 'number' && Number.isSafeInteger(raw.attackIndex) && raw.attackIndex >= 0
    && (raw.aimDx === undefined || (typeof raw.aimDx === 'number' && Number.isFinite(raw.aimDx)))
    && (raw.aimDy === undefined || (typeof raw.aimDy === 'number' && Number.isFinite(raw.aimDy)))
    && (raw.targetX === undefined || (typeof raw.targetX === 'number' && Number.isFinite(raw.targetX)));
}
function validBolts(raw: unknown, level: PlatformerLevel) {
  if (raw === undefined) return true;
  if (!Array.isArray(raw) || raw.length > 32) return false;
  return raw.every(b => record(b)
    && typeof b.id === 'number' && Number.isSafeInteger(b.id) && b.id >= 0
    && typeof b.x === 'number' && Number.isFinite(b.x) && Math.abs(b.x) <= level.worldBounds.width / 2 + 1
    && typeof b.y === 'number' && Number.isFinite(b.y) && Math.abs(b.y) <= level.worldBounds.height / 2 + 1
    && typeof b.vx === 'number' && Number.isFinite(b.vx)
    && typeof b.vy === 'number' && Number.isFinite(b.vy)
    && tick(b.expiresAt) && b.expiresAt >= 0);
}
function validFinish(t: unknown) {
  return t === null || (tick(t) && t >= 0);
}

export function isPlatformerState(raw: unknown): raw is PlatformerState {
  if (!record(raw) || !record(raw.switches)) return false;
  const level = findLevel(raw.levelId);
  if (!level || !Array.isArray(raw.riders) || raw.riders.length > 2 || !raw.riders.every(r => isRider(r, level))) return false;
  return validPresses(raw.presses, level)
    && validCrates(raw.crates, level)
    && validNpcs(raw.npcs, level)
    && validBoss(raw.boss, level)
    && validBolts(raw.bolts, level)
    && validPickups(raw.pickups, level)
    && validBroken(raw.broken, level)
    && validEncounters(raw.encounters, level)
    && validFinish(raw.finishedTick)
    && Object.entries(raw.switches).every(([id, n]) => (level.switches.some(s => s.id === id) || level.boss?.id === id) && tick(n) && n >= 0);
}

export function isPlatformerFrame(snapshot: Pick<EngineSnapshot, 'tick' | 'match' | 'players' | 'gameState'>) {
  const state = snapshot.gameState;
  if (!isPlatformerState(state) || state.riders.length !== snapshot.players.length) return false;
  if (snapshot.match.finished !== (state.finishedTick !== null) || (state.finishedTick ?? 0) > snapshot.tick) return false;
  const riderIds = new Set(state.riders.map(r => r.playerId));
  return riderIds.size === state.riders.length && snapshot.players.every(p => riderIds.delete(p.playerId))
    && Object.values(state.switches).every(t => t <= snapshot.tick)
    && Object.values(state.broken ?? {}).every(t => t <= snapshot.tick)
    && Object.values(state.encounters ?? {}).every(t => t <= snapshot.tick);
}
