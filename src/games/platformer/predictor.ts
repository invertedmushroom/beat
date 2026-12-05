import RAPIER from '@dimforge/rapier2d-compat';
import { initializeRapier } from '../../engine/rapier';
import type { PlayerSnapshot } from '../../engine/protocol';
import type { ClientPredictor } from '../types';
import { platformer, type PlatformerConfig } from './descriptor';
import { levelById } from './levels';
import { PlatformerWorld } from './physics';
import { isPlatformerState } from './state';
import { ferryX } from './levelSchema';

function predictionScene(levelId: string) {
  const world = new RAPIER.World({ x: 0, y: 0 });
  const tickRate = platformer.tickRate;
  world.timestep = 1 / tickRate;
  return { world, scene: new PlatformerWorld({ rapier: RAPIER, world, tickRate }, levelById(levelId), 0, {}) };
}

export async function createPlatformerPredictor(config: PlatformerConfig): Promise<ClientPredictor> {
  await initializeRapier();
  let current = predictionScene(config.levelId);
  let lastTick = -1, lastInput = -1;
  let previous: PlayerSnapshot | undefined;
  return {
    predictLocalPlayer(player, inputs, _dt, snapshot) {
      const state = snapshot.gameState;
      if (!isPlatformerState(state)) return player;
      if (current.scene.level.id !== state.levelId) {
        current.world.free();
        current = predictionScene(state.levelId);
        previous = undefined;
      }
      const { world, scene } = current;
      const motor = state.riders.find(r => r.playerId === player.playerId);
      const pending = inputs.filter(i => i.sequence > player.lastInputSequence).slice(0, 6);
      if (!motor || !pending.length) return player;
      const sequence = pending[pending.length - 1].sequence;
      if (snapshot.tick === lastTick && sequence === lastInput && previous) return previous;
      const rider = scene.resetPrediction(player, motor, snapshot.tick, state.switches, state.presses);
      let tick = snapshot.tick;
      for (const input of pending) {
        scene.input(player.playerId, input, tick);
        scene.advance(++tick, state.switches);
        world.step();
      }
      lastTick = snapshot.tick;
      lastInput = sequence;
      const pos = rider.body.translation();
      const deck = scene.level.movingPlatforms.find(f => f.id === rider.motor.support);
      if (deck) {
        // The scene is drawn at the authoritative tick. Predict the player's
        // walking offset on deck without drawing the ferry's motion twice.
        const start = state.switches[deck.startsWhen];
        pos.x += ferryX(deck, snapshot.tick, start) - ferryX(deck, tick, start);
      }
      previous = { ...player, x: pos.x, y: pos.y, vx: rider.player.vx, vy: rider.player.vy, facingDx: rider.player.facingDx };
      return previous;
    },
    destroy() { current.world.free(); },
  };
}
