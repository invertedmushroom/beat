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
  let lastRespawnTick = -1;
  let fromPose: PlayerSnapshot | undefined;
  let toPose: PlayerSnapshot | undefined;
  let displayed: PlayerSnapshot | undefined;
  let blendElapsed = 0;

  return {
    predictLocalPlayer(player, inputs, dtSeconds, snapshot) {
      const state = snapshot.gameState;
      if (!isPlatformerState(state)) return player;
      if (current.scene.level.id !== state.levelId) {
        current.world.free();
        current = predictionScene(state.levelId);
        fromPose = undefined;
        toPose = undefined;
        displayed = undefined;
        lastTick = -1;
        lastInput = -1;
      }
      const { world, scene } = current;
      const motor = state.riders.find(r => r.playerId === player.playerId);
      if (!motor) return player;
      const pending = inputs.filter(i => i.sequence > player.lastInputSequence).slice(0, 6);
      const sequence = pending.length ? pending[pending.length - 1].sequence : player.lastInputSequence;
      const respawned = lastRespawnTick >= 0 && player.respawnTick !== lastRespawnTick;
      lastRespawnTick = player.respawnTick;

      if (snapshot.tick !== lastTick || sequence !== lastInput || !toPose) {
        let nextTarget: PlayerSnapshot;
        if (!pending.length) {
          nextTarget = player;
        } else {
          const rider = scene.resetPrediction(player, motor, snapshot.tick, state.switches, state.presses, state.crates, state.npcs, state.broken);
          let tick = snapshot.tick;
          for (const input of pending) {
            scene.input(player.playerId, input, tick);
            scene.advance(++tick, state.switches);
            world.step();
          }
          const pos = rider.body.translation();
          const deck = scene.level.movingPlatforms.find(f => f.id === rider.motor.support);
          if (deck) {
            // The scene is drawn at visualTick. Anchor the predicted walking offset to
            // snapshot.tick so 1-tick display blending tracks ferryX(deck, visualTick).
            const start = state.switches[deck.startsWhen];
            pos.x += ferryX(deck, snapshot.tick, start) - ferryX(deck, tick, start);
          }
          nextTarget = {
            ...player,
            x: pos.x,
            y: pos.y,
            vx: rider.player.vx,
            vy: rider.player.vy,
            aimDx: rider.player.aimDx,
            aimDy: rider.player.aimDy,
            facingDx: rider.player.facingDx,
          };
        }
        const largeSnap = displayed && Math.hypot(nextTarget.x - displayed.x, nextTarget.y - displayed.y) > 2.5;
        fromPose = respawned || largeSnap ? undefined : (displayed ?? toPose);
        toPose = nextTarget;
        blendElapsed = 0;
        lastTick = snapshot.tick;
        lastInput = sequence;
      }

      if (!fromPose) {
        displayed = toPose;
        return toPose;
      }
      const stepDuration = 1 / platformer.tickRate;
      blendElapsed = Math.min(stepDuration, blendElapsed + Math.max(0, dtSeconds));
      const alpha = Math.min(1, blendElapsed / stepDuration);
      displayed = alpha >= 1
        ? toPose
        : {
            ...toPose,
            x: fromPose.x + (toPose.x - fromPose.x) * alpha,
            y: fromPose.y + (toPose.y - fromPose.y) * alpha,
            vx: fromPose.vx + (toPose.vx - fromPose.vx) * alpha,
            vy: fromPose.vy + (toPose.vy - fromPose.vy) * alpha,
          };
      return displayed;
    },
    destroy() { current.world.free(); },
  };
}
