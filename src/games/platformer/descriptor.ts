import type { GameDescriptor } from '../types';
import { campaignBounds, firstLevel, levelById, startingLevels } from './levels';
import { isPlatformerFrame } from './state';

export type PlatformerConfig = { levelId: string };
export const platformer: GameDescriptor<PlatformerConfig> = {
  id: 'platformer', version: 2, name: 'Floodgate Ferry', tickRate: 30, maxPlayers: 2,
  description: 'A co-op platformer for 1–2 players. Ride the ferry, climb the bellows gallery, cross the counterweight works, unlock the sluice vault, brave the tidal caverns, face The Gatekeeper, and breach the powderworks.',
  controlModes: { movement: 'platform', aim: 'free' },
  worldBounds: campaignBounds,
  camera: {
    mode: 'follow-local',
    viewportWorldHeight: 13,
    minViewportWorldWidth: 11.5,
    followDamping: 7.5,
    verticalFollowDamping: 3.2,
    verticalDeadzoneMeters: 2.8,
    verticalBiasMeters: -0.6,
    lookAheadMeters: 2.2,
    edgePeekMeters: 2.2,
    edgePeekDeadzone: 0.68,
  },
  setupPicker: { label: 'Starting level', choices: startingLevels },
  createDefaultConfig: () => ({ levelId: firstLevel.id }),
  validateConfig(raw) {
    if (!raw || typeof raw !== 'object' || !('levelId' in raw)) throw new Error('Choose a built-in platformer level');
    return { levelId: levelById(raw.levelId).id };
  },
  resolveWorldBounds: () => campaignBounds,
  isSnapshotState: isPlatformerFrame,
};

// Original single-stage recordings encode positions against the quay's 42 m span.
export const singleCrossing: GameDescriptor<PlatformerConfig> = {
  ...platformer, version: 1, worldBounds: firstLevel.worldBounds, setupPicker: undefined,
  resolveWorldBounds: () => firstLevel.worldBounds,
  validateConfig(raw) {
    const config = platformer.validateConfig(raw);
    if (config.levelId !== firstLevel.id) throw new Error('Unknown level for Floodgate Ferry v1');
    return config;
  },
  isSnapshotState: snapshot => isPlatformerFrame(snapshot) && snapshot.gameState?.levelId === firstLevel.id,
};
