import type { GameDescriptor } from '../../src/games/types';

export type ProbeConfig = { draws: number };

export const probeGame: GameDescriptor<ProbeConfig> = {
  id: 'rng-probe', version: 1, name: 'RNG probe', camera: { mode: 'fit-world' },
  tickRate: 30, maxPlayers: 2, worldBounds: { width: 20, height: 20 },
  createDefaultConfig: () => ({ draws: 2 }),
  validateConfig(raw) {
    if (!raw || typeof raw !== 'object' || !('draws' in raw) || raw.draws !== 2) throw new Error('Expected two draws');
    return { draws: raw.draws };
  },
  resolveWorldBounds() { return this.worldBounds; },
};
