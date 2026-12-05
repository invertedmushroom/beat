import RAPIER from '@dimforge/rapier2d-compat';
import { ARENA_CLASSIC_GAME_ID, ARENA_CLASSIC_VERSION } from '../games/arenaClassic/descriptor';
import type { GameModule, GameSetup, GameSimulation } from '../games/types';
import { createSeededRng } from './prng';
import type { EngineCheckpoint, EngineCommand, EngineEvent, Ruleset } from './protocol';
import { initializeRapier } from './rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from './rapierEvents';

interface WorkerPort {
  postMessage(event: EngineEvent): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<EngineCommand>) => void): void;
}

function selectGame(modules: readonly GameModule[], ruleset?: Ruleset, raw?: GameSetup) {
  const identity = raw ?? { gameId: ARENA_CLASSIC_GAME_ID, version: ARENA_CLASSIC_VERSION, config: ruleset };
  const game = modules.find(entry => entry.id === identity.gameId && entry.version === identity.version);
  if (!game) throw new Error(`Unavailable game ${identity.gameId} version ${identity.version}`);
  const config = game.validateConfig(identity.config);
  return { game, setup: { gameId: game.id, version: game.version, config },
    ruleset: game.id === ARENA_CLASSIC_GAME_ID ? config as Ruleset : ruleset,
    tickRate: game.resolveTickRate?.(config) ?? game.tickRate };
}

function recoveryState(checkpoint: EngineCheckpoint, gameId: string): number | undefined {
  const { snapshot } = checkpoint;
  if (snapshot.gameId !== undefined && snapshot.gameId !== gameId) throw new Error('Checkpoint game does not match setup');
  if (checkpoint.tick !== snapshot.tick) throw new Error('Checkpoint tick does not match snapshot');
  const state = checkpoint.rngState ?? snapshot.rngState;
  if (state !== undefined && (!Number.isInteger(state) || state < 0 || state > 0xffffffff)) throw new Error('Invalid checkpoint RNG state');
  return state;
}

function startMatch(port: WorkerPort, modules: readonly GameModule[], legacyRules: Ruleset | undefined, raw: GameSetup | undefined,
  seed: number, checkpoint?: EngineCheckpoint, localPlayerId?: string) {
  const { game, ruleset, setup, tickRate } = selectGame(modules, legacyRules, raw);
  const intervalMs = 1000 / tickRate;
  const rng = createSeededRng(seed);
  const restoredState = checkpoint && recoveryState(checkpoint, game.id);
  if (restoredState !== undefined) rng.setState(restoredState);
  const world = new RAPIER.World({ x: 0, y: 0 });
  world.timestep = 1 / tickRate;
  const queue = new RAPIER.EventQueue(true);
  const ctx = { rapier: RAPIER, world, rng, config: setup.config, tickRate, colliders: new ColliderMetadataRegistry(),
    notice: (message: string) => port.postMessage({ type: 'notice', message }) };
  let simulation: GameSimulation;
  try {
    simulation = checkpoint ? game.restoreCheckpoint(ctx, checkpoint, localPlayerId) : game.init(ctx);
    // Hydration may rebuild entities. Resume gameplay at the recorded draw.
    if (restoredState !== undefined) rng.setState(restoredState);
  } catch (error) {
    queue.free();
    world.free();
    throw error;
  }

  let tick = checkpoint?.tick ?? 0;
  let paused = false;
  let timer: ReturnType<typeof setTimeout>;
  let nextTick = performance.now() + intervalMs;
  const snapshot = (base = simulation.readSnapshot()) => ({ ...base, tick, gameId: game.id, rngState: rng.state() });
  const publish = () => port.postMessage({ type: 'snapshot', snapshot: snapshot() });
  function advance() {
    simulation.beforePhysics?.();
    world.step(queue);
    simulation.step(drainRapierEvents(world, queue));
    tick++;
    publish();
  }
  function schedule() {
    const now = performance.now();
    let steps = 0;
    while (now >= nextTick && steps < 5) {
      if (!paused) advance();
      nextTick += intervalMs;
      steps++;
    }
    if (now >= nextTick) nextTick = now + intervalMs;
    port.postMessage({ type: 'timing', timing: { tick, intervalMs, nextTickAtMs: performance.timeOrigin + nextTick } });
    timer = setTimeout(schedule, Math.max(0, nextTick - performance.now()));
  }

  port.postMessage({ type: 'ready', setup, ruleset });
  if (checkpoint) publish();
  timer = setTimeout(schedule, intervalMs);
  return {
    simulation,
    exportCheckpoint(): EngineCheckpoint {
      const details = simulation.exportCheckpoint?.();
      return { ...details, version: 1, ruleset, setup, tick, rngState: rng.state(), snapshot: snapshot(details?.snapshot) };
    },
    setPaused(value: boolean) { paused = value; },
    publishIfPaused() { if (paused) publish(); },
    stop() { clearTimeout(timer); queue.free(); world.free(); },
  };
}

export function installGameWorker(port: WorkerPort, modules: readonly GameModule[]): void {
  let match: ReturnType<typeof startMatch> | undefined;
  const ready = initializeRapier().then(() => port.postMessage({ type: 'notice', message: 'Rapier2D ready' }));
  function handle(command: EngineCommand) {
    switch (command.type) {
      case 'stop':
        match?.stop();
        match = undefined;
        return;
      case 'init':
      case 'restore-checkpoint': {
        match?.stop();
        match = undefined;
        if (command.type === 'init') match = startMatch(port, modules, command.ruleset, command.setup, command.seed);
        else {
          const checkpoint = command.checkpoint;
          match = startMatch(port, modules, checkpoint.ruleset, checkpoint.setup, 1, checkpoint, command.localPlayerId);
        }
        return;
      }
      case 'export-checkpoint':
        if (!match) throw new Error('Cannot export checkpoint before engine initialization');
        port.postMessage({ type: 'checkpoint', checkpoint: match.exportCheckpoint() });
        return;
      default:
        if (match) handleMatchCommand(match, command);
    }
  }
  port.addEventListener('message', ({ data }) => {
    void ready.then(() => handle(data)).catch((error: unknown) => port.postMessage({
      type: data.type === 'export-checkpoint' ? 'checkpoint-error' : 'error',
      message: error instanceof Error ? error.message : String(error),
    }));
  });
}

function handleMatchCommand(match: ReturnType<typeof startMatch>,
  command: Exclude<EngineCommand, { type: 'stop' | 'init' | 'restore-checkpoint' | 'export-checkpoint' }>) {
  const game = match.simulation;
  switch (command.type) {
    case 'add-player': game.addPlayer(command.player); break;
    case 'remove-player': game.removePlayer(command.playerId); break;
    case 'input': game.submitInput(command.playerId, command.input); return;
    case 'set-player-latency': game.setPlayerLatency?.(command.playerId, command.rttMs); return;
    case 'set-paused': match.setPaused(command.paused); break;
    case 'reset-objectives': game.resetObjectives?.(); break;
    case 'clear-trace': game.clearTrace?.(); break;
  }
  match.publishIfPaused();
}
