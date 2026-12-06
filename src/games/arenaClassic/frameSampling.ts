import type { Ruleset } from '../../engine/protocol';
import type { GameFrameSampling } from '../types';

export function arenaFrameSampling(rules: Ruleset): GameFrameSampling {
  const resetsOnScore = new Set(rules.objectives.filter(o => o.kind === 'relicPush' && o.resetOnScore).map(o => o.id));
  return {
    objectiveReset: (older, newer, elapsedTicks) =>
      resetsOnScore.has(newer.objectiveId) && newer.scoreCooldownTicks > Math.max(0, older.scoreCooldownTicks - elapsedTicks),
  };
}
