import { createDefaultRuleset } from '../../engine/defaultRules';
import type { Ruleset } from '../../engine/protocol';
import { validateRuleset } from '../../engine/rulesValidation';
import type { GameDescriptor, GameSetup, WorldBounds } from '../types';

export const ARENA_CLASSIC_GAME_ID = 'arena-classic';
export const ARENA_CLASSIC_VERSION = 1;

export const arenaClassicDescriptor: GameDescriptor<Ruleset> = {
  id: ARENA_CLASSIC_GAME_ID,
  name: 'Arena Classic',
  version: ARENA_CLASSIC_VERSION,
  tickRate: 30,
  maxPlayers: 16,
  worldBounds: { width: 24, height: 14 },
  camera: { mode: 'fit-world' },

  createDefaultConfig(): Ruleset {
    return createDefaultRuleset();
  },

  validateConfig(raw: unknown): Ruleset {
    return validateRuleset(raw);
  },

  resolveWorldBounds(config: Ruleset): WorldBounds {
    return { width: config.arena.width, height: config.arena.height };
  },

  resolveTickRate(config: Ruleset): number {
    return config.tickRate;
  },

  resolveMaxPlayers(config: Ruleset): number {
    return config.maxPlayers;
  },
};

export function createArenaClassicSetup(ruleset: Ruleset): GameSetup<Ruleset> {
  return {
    gameId: ARENA_CLASSIC_GAME_ID,
    version: ARENA_CLASSIC_VERSION,
    config: validateRuleset(ruleset),
  };
}
