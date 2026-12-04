import type { EngineCheckpoint, EngineSnapshot, Ruleset } from '../../engine/protocol';
import { ARENA_CLASSIC_GAME_ID, ARENA_CLASSIC_VERSION, arenaClassicDescriptor, createArenaClassicSetup } from './descriptor';

export { ARENA_CLASSIC_GAME_ID, ARENA_CLASSIC_VERSION, arenaClassicDescriptor, createArenaClassicSetup };

export function checkpointFromArenaSnapshot(snapshot: EngineSnapshot, ruleset: Ruleset): EngineCheckpoint {
  return {
    version: 1,
    tick: snapshot.tick,
    ruleset,
    setup: createArenaClassicSetup(ruleset),
    rngState: snapshot.rngState,
    snapshot,
  };
}
