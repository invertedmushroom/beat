import type { Ruleset } from '../../engine/protocol';
import type { GameModule } from '../types';
import { arenaClassicDescriptor } from './descriptor';
import { createArenaSimulation } from './simulation';

export const arenaClassicModule: GameModule<Ruleset> = {
  ...arenaClassicDescriptor,
  init: ctx => createArenaSimulation(ctx),
  restoreCheckpoint: (ctx, checkpoint, localPlayerId) => createArenaSimulation(ctx, checkpoint, localPlayerId),
};
