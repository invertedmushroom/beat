import floodgate from '../../../tiled/levels/floodgate.tmj';
import bellows from '../../../tiled/levels/bellows.tmj';
import pressworks from '../../../tiled/levels/pressworks.tmj';
import vault from '../../../tiled/levels/vault.tmj';
import caverns from '../../../tiled/levels/caverns.tmj';
import gatekeeper from '../../../tiled/levels/gatekeeper.tmj';
import powderworks from '../../../tiled/levels/powderworks.tmj';
import sunkenlock from '../../../tiled/levels/sunkenlock.tmj';
import { validatePlatformerLevel, type PlatformerLevel } from './levelSchema';

const levels = [floodgate, bellows, pressworks, vault, caverns, gatekeeper, powderworks, sunkenlock];
const extraLevels = new Map<string, PlatformerLevel>();
export const firstLevel = levels[0];
export const startingLevels = levels.map(({ id, name }) => ({ id, label: name, config: { levelId: id } }));
// Every stage in this version uses one coordinate envelope on the wire and in archives.
export const campaignBounds = { width: 148, height: 22 };
export function successor(level: typeof firstLevel) {
  const idx = levels.indexOf(level);
  return idx >= 0 ? levels[idx + 1] : undefined;
}
for (const level of levels) {
  if (level.worldBounds.width > campaignBounds.width || level.worldBounds.height > campaignBounds.height)
    throw new Error('Level exceeds the campaign coordinate range: ' + level.id);
}
if (new Set(levels.map(level => level.id)).size !== levels.length)
  throw new Error('Platformer campaign maps must have distinct levelId values');

/** Registers an inline fixture level for lookup by `findLevel`/`levelById` without altering the live campaign roster. */
export function registerPlatformerLevel(level: PlatformerLevel): () => void {
  validatePlatformerLevel(level);
  if (level.worldBounds.width > campaignBounds.width || level.worldBounds.height > campaignBounds.height) {
    throw new Error('Fixture exceeds the campaign coordinate range: ' + level.id);
  }
  extraLevels.set(level.id, level);
  return () => {
    if (extraLevels.get(level.id) === level) extraLevels.delete(level.id);
  };
}

export function findLevel(id: unknown) {
  return levels.find(level => level.id === id) ?? (typeof id === 'string' ? extraLevels.get(id) : undefined);
}

export function levelById(id: unknown) {
  const level = findLevel(id);
  if (!level) throw new Error('Unknown platformer level: ' + String(id));
  return level;
}
