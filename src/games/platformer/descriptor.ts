import type { GameDescriptor } from '../types';
import { firstLevel, levelById } from './levels';
import { isPlatformerFrame } from './state';

export type PlatformerConfig = { levelId: string };
export const platformer: GameDescriptor<PlatformerConfig> = {
  id: 'platformer', version: 1, name: 'Floodgate Ferry', tickRate: 30, maxPlayers: 2,
  description: 'A co-op platformer for 1–2 players. Open the sluice and send a rider across to the beacon.',
  controlModes: { movement: 'platform', aim: 'free' },
  worldBounds: firstLevel.worldBounds,
  camera: { mode: 'follow-local', viewportWorldHeight: 13, followDamping: 9, lookAheadMeters: 1.6 },
  createDefaultConfig: () => ({ levelId: firstLevel.id }),
  validateConfig(raw) {
    if (!raw || typeof raw !== 'object' || !('levelId' in raw)) throw new Error('Choose a built-in platformer level');
    return { levelId: levelById(raw.levelId).id };
  },
  resolveWorldBounds: config => levelById(config.levelId).worldBounds,
  isSnapshotState: isPlatformerFrame,
};
