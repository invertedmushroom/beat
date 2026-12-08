import { validatePlatformerLevel } from '../levelSchema';
import { floodgate } from './floodgate';
import { bellows } from './bellows';
import { pressworks } from './pressworks';
import { vault } from './vault';
import { caverns } from './caverns';
import { gatekeeper } from './gatekeeper';

export const firstLevel = floodgate;
const levels = [floodgate, bellows, pressworks, vault, caverns, gatekeeper];
export const startingLevels = levels.map(({ id, name }) => ({ id, label: name, config: { levelId: id } }));
// Every stage in this version uses one coordinate envelope on the wire and in archives.
export const campaignBounds = { width: 148, height: 22 };
export function successor(level: typeof firstLevel) {
  return levels[levels.indexOf(level) + 1];
}
for (const level of levels) {
  validatePlatformerLevel(level);
  if (level.worldBounds.width > campaignBounds.width || level.worldBounds.height > campaignBounds.height)
    throw new Error('Level exceeds the campaign coordinate range: ' + level.id);
}

export function findLevel(id: unknown) {
  return levels.find(level => level.id === id);
}

export function levelById(id: unknown) {
  const level = findLevel(id);
  if (!level) throw new Error('Unknown platformer level: ' + String(id));
  return level;
}
