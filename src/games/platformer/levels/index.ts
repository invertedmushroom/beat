import { validatePlatformerLevel } from '../levelSchema';
import { floodgate } from './floodgate';

export const firstLevel = floodgate;
const levels = [floodgate];
for (const level of levels) validatePlatformerLevel(level);

export function findLevel(id: unknown) {
  return levels.find(level => level.id === id);
}

export function levelById(id: unknown) {
  const level = findLevel(id);
  if (!level) throw new Error('Unknown platformer level: ' + String(id));
  return level;
}
