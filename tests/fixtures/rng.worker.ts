import { installGameWorker } from '../../src/engine/gameWorker';
import type { EngineSnapshot } from '../../src/engine/protocol';
import type { GameInitContext, GameModule, GamePresentationEvent, GameSimulation } from '../../src/games/types';

import { probeGame, type ProbeConfig } from './rngGame';

function simulation(ctx: GameInitContext<ProbeConfig>, initialTick: number): GameSimulation {
  const { rapier, world } = ctx;
  const sensor = world.createRigidBody(rapier.RigidBodyDesc.fixed());
  world.createCollider(rapier.ColliderDesc.ball(2).setSensor(true).setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS), sensor);
  world.createCollider(rapier.ColliderDesc.ball(1), world.createRigidBody(rapier.RigidBodyDesc.dynamic()));
  let tick = initialTick;
  let events: GamePresentationEvent[] = [];
  return {
    addPlayer() {}, removePlayer() {}, submitInput() {},
    step(physics) {
      tick++;
      events = Array.from({ length: ctx.config.draws }, (_, i) => ({
        id: tick * 10 + i, tick, kind: 'draw', x: 0, y: 0, scale: ctx.rng.next(),
      }));
      if (physics.contacts.some(contact => contact.started && contact.sensor)) {
        events.push({ id: tick * 10 + events.length, tick, kind: 'contact', x: 0, y: 0 });
      }
    },
    readSnapshot(): EngineSnapshot {
      return { tick, nowMs: tick * 1000 / ctx.tickRate, rulesetId: 'probe', events,
        match: { elapsedTicks: tick, durationTicks: 99, remainingTicks: 99 - tick, scoreLimit: 0, finished: false, teams: [] },
        players: [], objectives: [], projectiles: [], physicsBodies: [], constraints: [],
        effects: [], combatTexts: [], mechanicTraces: [], aiTraces: [] };
    },
  };
}

const probe: GameModule<ProbeConfig> = {
  ...probeGame,
  init: ctx => simulation(ctx, 0),
  restoreCheckpoint: (ctx, checkpoint) => simulation(ctx, checkpoint.tick),
};

installGameWorker(self, [probe]);
