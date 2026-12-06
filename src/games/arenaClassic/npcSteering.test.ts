import RAPIER from '@dimforge/rapier2d-compat';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultRuleset } from '../../engine/defaultRules';
import { createSeededRng } from '../../engine/prng';
import { initializeRapier } from '../../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../../engine/rapierEvents';
import { arenaClassicModule } from './index';

const cleanup: (() => void)[] = [];
beforeAll(initializeRapier);
afterEach(() => { for (const free of cleanup.splice(0)) free(); });

describe('Arena Classic Context Steering NPCs', () => {
  it('steers around a central pillar obstacle instead of freezing directly behind it', () => {
    const world = new RAPIER.World({ x: 0, y: 0 });
    const queue = new RAPIER.EventQueue(true);
    cleanup.push(() => { queue.free(); world.free(); });

    const ruleset = createDefaultRuleset();
    ruleset.obstacles = [{ id: 'center-pillar', x: 0, y: 0, halfWidth: 1.1, halfHeight: 1.1 }];
    ruleset.objectives = [];
    ruleset.npcs.sessionSpawns = [];
    ruleset.npcs.labSpawns = [];
    world.timestep = 1 / ruleset.tickRate;

    const sim = arenaClassicModule.init({
      rapier: RAPIER,
      world,
      rng: createSeededRng(42),
      config: ruleset,
      tickRate: ruleset.tickRate,
      colliders: new ColliderMetadataRegistry(),
      notice() {},
    });

    // Place target player east of the central pillar and a seeking NPC west of it.
    sim.addPlayer({
      playerId: 'hero',
      peerId: 'hero',
      displayName: 'Hero',
      hue: 200,
      local: true,
      team: 'alpha',
      spawnPoint: { x: 6, y: 0 },
    });
    sim.addPlayer({
      playerId: 'bot',
      peerId: 'bot',
      displayName: 'Seeker',
      hue: 15,
      local: false,
      role: 'npc',
      team: 'beta',
      spawnPoint: { x: -3.2, y: 0.05 },
      npc: {
        archetypeId: 'seeker',
        team: 'beta',
        hpMultiplier: 1,
        speedMultiplier: 1,
        loadoutAbilityIds: ruleset.loadout.abilityIds.slice(),
        behavior: { mode: 'seek', aggroRange: 20, preferredRange: 1.5, wanderRadius: 0 },
        casting: { slots: [], minRange: 0, maxRange: 0 },
      },
    });

    let maxLateralDeviation = 0;
    for (let i = 0; i < 60; i++) {
      sim.beforePhysics?.();
      world.step(queue);
      sim.step(drainRapierEvents(world, queue));
      const bot = sim.readSnapshot().players.find(p => p.playerId === 'bot')!;
      maxLateralDeviation = Math.max(maxLateralDeviation, Math.abs(bot.y));
    }
    const finalBot = sim.readSnapshot().players.find(p => p.playerId === 'bot')!;
    // Bot must steer laterally around the pillar (y > 1.0) and make real forward progress east.
    expect(maxLateralDeviation).toBeGreaterThan(1.0);
    expect(finalBot.x).toBeGreaterThan(-1.0);
  });
});
