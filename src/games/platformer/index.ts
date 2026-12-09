import { RecentPresentationEvents } from '../presentationEvents';
import type { EngineSnapshot } from '../../engine/protocol';
import type { GameInitContext, GameModule, GameSimulation } from '../types';
import { platformer, singleCrossing, type PlatformerConfig } from './descriptor';
import { stepEncounterEffects } from './encounters';
import { areExitSwitchesActive, type PlatformerLevel } from './levelSchema';
import { levelById, successor } from './levels';
import { PlatformerWorld } from './physics';
import { isPlatformerState, type PlatformerState } from './state';

function restorePlayers(scene: PlatformerWorld, restored: EngineSnapshot, state: PlatformerState) {
  for (const p of restored.players) {
    const motor = state.riders.find(r => r.playerId === p.playerId);
    if (!motor) throw new Error('Missing platformer rider state');
    scene.add({ ...p, local: false }, p, motor);
  }
  // An intentional handoff can prune a carrier from the player roster.
  for (const actor of [...scene.crates.values(), ...scene.npcs.values()]) {
    if (actor.heldBy && !scene.riders.has(actor.heldBy)) actor.setHeld(undefined);
  }
}

type NextLevel = (current: PlatformerLevel) => PlatformerLevel | undefined;
function simulate(ctx: GameInitContext<PlatformerConfig>, nextLevel: NextLevel, state: PlatformerState, restored?: EngineSnapshot): GameSimulation {
  let tick = restored?.tick ?? 0;
  let finishedTick = state.finishedTick;
  const events = new RecentPresentationEvents(restored?.events);
  let switches = { ...state.switches };
  let pickups: Record<string, number> = { ...(state.pickups ?? {}) };
  let encounters: Record<string, number> = { ...(state.encounters ?? {}) };
  let scene = new PlatformerWorld(ctx, levelById(state.levelId), tick, switches, state.presses, state.crates, state.npcs, state.bolts, state.boss, state.broken);
  if (restored) restorePlayers(scene, restored, state);

  function enterLevel(next: PlatformerLevel) {
    const party = [...scene.riders.values()];
    scene.dispose();
    switches = {};
    pickups = {};
    encounters = {};
    events.clear();
    scene = new PlatformerWorld(ctx, next, tick, switches);
    for (const { player, motor } of party) {
      scene.add({ ...player, local: false });
      const rider = scene.riders.get(player.playerId)!;
      rider.player.respawnTick = tick;
      rider.player.lastInputSequence = player.lastInputSequence;
      rider.player.jumpHeld = player.jumpHeld;
      rider.motor.move = motor.move;
    }
  }

  function startEncounter(encounterId: string) {
    if (encounters[encounterId] !== undefined) return;
    encounters[encounterId] = tick;
  }

  function activePickupsState(): { pickups?: Record<string, number> } {
    const entries = Object.entries(pickups).filter(([, readyAt]) => readyAt > tick);
    return entries.length ? { pickups: Object.fromEntries(entries) } : {};
  }

  function encountersState(): { encounters?: Record<string, number> } {
    return Object.keys(encounters).length ? { encounters: { ...encounters } } : {};
  }

  return {
    addPlayer: p => scene.add(p),
    removePlayer: id => scene.remove(id),
    submitInput: (id, input) => scene.input(id, input, tick),
    beforePhysics() { scene.advance(tick + 1, switches); },
    step(physics) {
      tick++;
      const level = scene.level;
      for (const rider of scene.resolveNpcAndBoltInteractions(tick)) {
        const p = rider.body.translation();
        scene.respawn(rider, tick);
        events.emit(tick, 'hazard', p.x, p.y, rider.player.playerId);
      }
      if (scene.boss) {
        if (scene.boss.state === 'intro') startEncounter('gatekeeper-intro');
        if (scene.boss.isActive() && scene.boss.phase >= 2) startEncounter('gatekeeper-phase2');
        if (scene.boss.isActive() && scene.boss.phase >= 3) startEncounter('gatekeeper-phase3');
        if (scene.boss.hp <= 0) {
          startEncounter('gatekeeper-defeat');
          if (switches[scene.boss.spec.id] === undefined) {
            switches[scene.boss.spec.id] = tick;
            scene.updateDoors(switches, tick);
            events.emit(tick, 'switch', scene.boss.x, scene.boss.y);
          }
        }
      }
      for (const trigger of scene.evaluateEncounterTriggers(switches, tick, encounters)) {
        startEncounter(trigger.encounterId);
      }
      const encounterEffects = stepEncounterEffects(level, encounters, tick, switches);
      if (encounterEffects.activatedSwitches.length) {
        scene.updateDoors(switches, tick);
      }
      for (const cue of encounterEffects.cues) {
        events.emit(tick, cue.kind, cue.x, cue.y);
      }
      scene.clampDynamicBodies(tick);
      const { activated, pulsed } = scene.evaluateSwitches(switches, tick);
      const pulsedIds = new Set(pulsed.map(sw => sw.id));
      scene.triggerCrateRespawns(pulsedIds, tick);
      for (const cue of scene.drainCues()) {
        events.emit(tick, cue.kind, cue.x, cue.y, cue.playerId);
      }
      const emittedSwitchIds = new Set<string>();
      for (const sw of [...activated, ...pulsed]) {
        if (emittedSwitchIds.has(sw.id)) continue;
        emittedSwitchIds.add(sw.id);
        events.emit(tick, 'switch', sw.x, sw.y);
      }
      let crossed = false;
      scene.contacts(physics, (rider, { kind, rect, pickup }) => {
        switch (kind) {
          case 'switch':
            return;
          case 'pickup':
            if (!pickup || (pickups[pickup.id] ?? 0) > tick) return;
            pickups[pickup.id] = tick + pickup.respawnTicks;
            scene.applyPickup(rider, pickup, tick);
            break;
          case 'checkpoint':
            if (rider.motor.checkpoint === rect.id) return;
            rider.motor.checkpoint = rect.id; break;
          case 'hazard': scene.respawn(rider, tick); break;
          case 'exit':
            if (finishedTick !== null || !areExitSwitchesActive(level, switches, tick)) return;
            crossed = true;
            break;
        }
        events.emit(tick, kind, rect.x, rect.y, rider.player.playerId);
      });
      if (crossed) {
        const next = nextLevel(level);
        if (next) {
          enterLevel(next);
          events.emit(tick, 'arrival', next.spawns[0].x, next.spawns[0].y);
          return;
        }
        finishedTick = tick;
      }
      for (const rider of scene.riders.values()) {
        if (rider.body.translation().y > level.worldBounds.height / 2) scene.respawn(rider, tick);
        Object.assign(rider.player, rider.body.translation());
        if (rider.player.anim?.clip === 'land' && rider.player.anim.startTick === tick)
          events.emit(tick, 'land', rider.player.x, rider.player.y + 0.65, rider.player.playerId);
      }
    },
    readSnapshot(): EngineSnapshot {
      const riders = [...scene.riders.values()];
      return { tick, nowMs: tick * 1000 / ctx.tickRate, gameId: platformer.id, rulesetId: platformer.id,
        gameState: {
          levelId: scene.level.id,
          ...scene.pressState(),
          ...scene.crateState(),
          ...scene.npcState(tick),
          ...scene.bossState(),
          ...scene.boltState(),
          ...scene.brokenState(),
          ...activePickupsState(),
          ...encountersState(),
          switches: { ...switches },
          finishedTick,
          riders: riders.map(r => ({ ...r.motor, ...(r.motor.tether ? { tether: { ...r.motor.tether } } : {}) })),
        } satisfies PlatformerState,
        events: events.at(tick), players: riders.map(r => structuredClone(r.player)),
        match: { elapsedTicks: tick, remainingTicks: 0, durationTicks: 0, scoreLimit: 1, finished: finishedTick !== null, teams: [] },
        objectives: [], projectiles: [], physicsBodies: [], constraints: [], effects: [], combatTexts: [], mechanicTraces: [], aiTraces: [],
      };
    },
  };
}

function game(descriptor: typeof platformer, next: NextLevel): GameModule<PlatformerConfig> {
  return {
    ...descriptor,
    init: ctx => simulate(ctx, next, { levelId: ctx.config.levelId, switches: {}, riders: [], finishedTick: null }),
    restoreCheckpoint(ctx, { snapshot }) {
      if (!isPlatformerState(snapshot.gameState)) throw new Error('Invalid platformer checkpoint');
      descriptor.validateConfig({ levelId: snapshot.gameState.levelId });
      return simulate(ctx, next, snapshot.gameState, snapshot);
    },
  };
}

export const platformerModule = game(platformer, successor);
export const singleCrossingModule = game(singleCrossing, () => undefined);
