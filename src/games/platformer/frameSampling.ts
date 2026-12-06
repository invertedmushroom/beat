import type { GameFrameSampling } from '../types';
import type { PressMotion } from './springPress';
import { findLevel } from './levels';

export const platformerFrameSampling: GameFrameSampling = {
  sceneForSnapshot: snapshot => findLevel(snapshot.gameState?.levelId),
  interpolateState: interpolatePresses,
};

function interpolatePresses(
  baseState: Record<string, unknown> | undefined,
  otherState: Record<string, unknown> | undefined,
  towardOther: number,
): Record<string, unknown> | undefined {
  if (!baseState || !otherState || towardOther === 0) return baseState;
  const prevPresses = otherState.presses;
  const currPresses = baseState.presses;
  if (!isRecord(prevPresses) || !isRecord(currPresses)) return baseState;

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
  return changed ? { ...baseState, presses: nextPresses } : baseState;
}

function isMotion(value: unknown): value is PressMotion {
  return isRecord(value) && typeof value.y === 'number' && typeof value.vy === 'number';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
