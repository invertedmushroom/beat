import type { EngineSnapshot } from '../../engine/protocol';
import type { GameInitContext, GameModule, GamePresentationEvent, GameSimulation } from '../types';
import { platformer, type PlatformerConfig } from './descriptor';
import { levelById } from './levels';
import { FerryWorld } from './physics';
import { isPlatformerState, type PlatformerState } from './state';

function restorePlayers(scene: FerryWorld, restored: EngineSnapshot, state: PlatformerState) {
  for (const p of restored.players) {
    const motor = state.riders.find(r => r.playerId === p.playerId);
    if (!motor) throw new Error('Missing platformer rider state');
    scene.add({ ...p, local: false }, p, motor);
  }
}

function simulate(ctx: GameInitContext<PlatformerConfig>, state: PlatformerState, restored?: EngineSnapshot): GameSimulation {
  const level = levelById(state.levelId);
  let tick = restored?.tick ?? 0;
  let finishedTick = state.finishedTick;
  let events = structuredClone(restored?.events ?? []);
  const switches = { ...state.switches };
  const scene = new FerryWorld(ctx, level, tick, switches);
  if (restored) restorePlayers(scene, restored, state);

  function emit(kind: string, x: number, y: number, actorId?: string) {
    const event: GamePresentationEvent = { id: tick * 64 + events.filter(e => e.tick === tick).length, tick, kind, x, y, actorId };
    events.push(event);
  }

  return {
    addPlayer: p => scene.add(p),
    removePlayer: id => scene.remove(id),
    submitInput: (id, input) => scene.input(id, input, tick),
    beforePhysics() { scene.advance(tick + 1, switches); },
    step(physics) {
      tick++;
      events = events.filter(e => tick - e.tick <= 12);
      scene.contacts(physics, (rider, { kind, rect }) => {
        switch (kind) {
          case 'switch':
            if (switches[rect.id] !== undefined) return;
            switches[rect.id] = tick;
            scene.updateDoors(switches);
            break;
          case 'checkpoint':
            if (rider.motor.checkpoint === rect.id) return;
            rider.motor.checkpoint = rect.id; break;
          case 'hazard': scene.respawn(rider, tick); break;
          case 'exit':
            if (finishedTick !== null || !level.switches.every(s => switches[s.id] !== undefined)) return;
            finishedTick = tick;
            break;
        }
        emit(kind, rect.x, rect.y, rider.player.playerId);
      });
      for (const rider of scene.riders.values()) {
        if (rider.body.translation().y > level.worldBounds.height / 2) scene.respawn(rider, tick);
        Object.assign(rider.player, rider.body.translation());
        if (rider.player.anim?.clip === 'land' && rider.player.anim.startTick === tick)
          emit('land', rider.player.x, rider.player.y + 0.65, rider.player.playerId);
      }
    },
    readSnapshot(): EngineSnapshot {
      const riders = [...scene.riders.values()];
      return { tick, nowMs: tick * 1000 / ctx.tickRate, gameId: platformer.id, rulesetId: platformer.id,
        gameState: { levelId: level.id, switches: { ...switches }, finishedTick, riders: riders.map(r => ({ ...r.motor })) } satisfies PlatformerState,
        events: [...events], players: riders.map(r => structuredClone(r.player)),
        match: { elapsedTicks: tick, remainingTicks: 0, durationTicks: 0, scoreLimit: 1, finished: finishedTick !== null, teams: [] },
        objectives: [], projectiles: [], physicsBodies: [], constraints: [], effects: [], combatTexts: [], mechanicTraces: [], aiTraces: [],
      };
    },
  };
}

export const platformerModule: GameModule<PlatformerConfig> = {
  ...platformer,
  init: ctx => simulate(ctx, { levelId: ctx.config.levelId, switches: {}, riders: [], finishedTick: null }),
  restoreCheckpoint(ctx, { snapshot }) {
    if (!isPlatformerState(snapshot.gameState)) throw new Error('Invalid platformer checkpoint');
    return simulate(ctx, snapshot.gameState, snapshot);
  },
};
