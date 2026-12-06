import type { GameFrameSampling } from '../types';
import type { PressMotion } from './springPress';
import type { BoltState, CrateState, NpcState } from './state';
import { findLevel } from './levels';

export const platformerFrameSampling: GameFrameSampling = {
  sceneForSnapshot: snapshot => findLevel(snapshot.gameState?.levelId),
  interpolateState: interpolateDynamicState,
};

function interpolateDynamicState(
  baseState: Record<string, unknown> | undefined,
  otherState: Record<string, unknown> | undefined,
  towardOther: number,
): Record<string, unknown> | undefined {
  if (!baseState || !otherState || towardOther === 0) return baseState;
  const presses = interpolatePresses(baseState.presses, otherState.presses, towardOther);
  const crates = interpolateCrates(baseState.crates, otherState.crates, towardOther);
  const npcs = interpolateNpcs(baseState.npcs, otherState.npcs, towardOther);
  const bolts = interpolateBolts(baseState.bolts, otherState.bolts, towardOther);
  if (!presses && !crates && !npcs && !bolts) return baseState;
  return {
    ...baseState,
    ...(presses ? { presses } : {}),
    ...(crates ? { crates } : {}),
    ...(npcs ? { npcs } : {}),
    ...(bolts ? { bolts } : {}),
  };
}

function interpolatePresses(
  currPresses: unknown,
  prevPresses: unknown,
  towardOther: number,
): Record<string, unknown> | undefined {
  if (!isRecord(prevPresses) || !isRecord(currPresses)) return undefined;
  let changed = false;
  const nextPresses: Record<string, unknown> = {};
  for (const [id, currMotion] of Object.entries(currPresses)) {
    const prevMotion = prevPresses[id];
    if (isMotion(currMotion) && isMotion(prevMotion)) {
      nextPresses[id] = {
        ...currMotion,
        y: currMotion.y + (prevMotion.y - currMotion.y) * towardOther,
        vy: currMotion.vy + (prevMotion.vy - currMotion.vy) * towardOther,
      };
      changed = true;
    } else {
      nextPresses[id] = currMotion;
    }
  }
  return changed ? nextPresses : undefined;
}

function interpolateCrates(
  currCrates: unknown,
  prevCrates: unknown,
  towardOther: number,
): Record<string, unknown> | undefined {
  if (!isRecord(prevCrates) || !isRecord(currCrates)) return undefined;
  let changed = false;
  const nextCrates: Record<string, unknown> = {};
  for (const [id, curr] of Object.entries(currCrates)) {
    const prev = prevCrates[id];
    if (isCrate(curr) && isCrate(prev) && curr.heldBy === prev.heldBy && Math.hypot(curr.x - prev.x, curr.y - prev.y) < 3.5) {
      nextCrates[id] = {
        ...curr,
        x: curr.x + (prev.x - curr.x) * towardOther,
        y: curr.y + (prev.y - curr.y) * towardOther,
      };
      changed = true;
    } else {
      nextCrates[id] = curr;
    }
  }
  return changed ? nextCrates : undefined;
}

function interpolateNpcs(
  currNpcs: unknown,
  prevNpcs: unknown,
  towardOther: number,
): Record<string, unknown> | undefined {
  if (!isRecord(prevNpcs) || !isRecord(currNpcs)) return undefined;
  let changed = false;
  const nextNpcs: Record<string, unknown> = {};
  for (const [id, curr] of Object.entries(currNpcs)) {
    const prev = prevNpcs[id];
    if (isNpc(curr) && isNpc(prev) && curr.heldBy === prev.heldBy && Math.hypot(curr.x - prev.x, curr.y - prev.y) < 3.5) {
      nextNpcs[id] = {
        ...curr,
        x: curr.x + (prev.x - curr.x) * towardOther,
        y: curr.y + (prev.y - curr.y) * towardOther,
      };
      changed = true;
    } else {
      nextNpcs[id] = curr;
    }
  }
  return changed ? nextNpcs : undefined;
}

function interpolateBolts(
  currBolts: unknown,
  prevBolts: unknown,
  towardOther: number,
): BoltState[] | undefined {
  if (!Array.isArray(currBolts) || !Array.isArray(prevBolts) || !currBolts.length) return undefined;
  const prevById = new Map<number, BoltState>();
  for (const b of prevBolts) {
    if (isBolt(b)) prevById.set(b.id, b);
  }
  let changed = false;
  const next: BoltState[] = [];
  for (const curr of currBolts) {
    if (!isBolt(curr)) continue;
    const prev = prevById.get(curr.id);
    if (prev && Math.hypot(curr.x - prev.x, curr.y - prev.y) < 4) {
      next.push({
        ...curr,
        x: curr.x + (prev.x - curr.x) * towardOther,
        y: curr.y + (prev.y - curr.y) * towardOther,
      });
      changed = true;
    } else {
      next.push(curr);
    }
  }
  return changed ? next : undefined;
}

function isMotion(value: unknown): value is PressMotion {
  return isRecord(value) && typeof value.y === 'number' && typeof value.vy === 'number';
}

function isCrate(value: unknown): value is CrateState {
  return isRecord(value) && typeof value.x === 'number' && typeof value.y === 'number';
}

function isNpc(value: unknown): value is NpcState {
  return isRecord(value) && typeof value.x === 'number' && typeof value.y === 'number';
}

function isBolt(value: unknown): value is BoltState {
  return isRecord(value) && typeof value.id === 'number' && typeof value.x === 'number' && typeof value.y === 'number';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
