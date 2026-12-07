import type { EngineSnapshot, Ruleset } from '../engine/protocol';
import { stableJson } from '../utils/stableJson';
import { sha256Hex } from '../utils/hash';
import { ARENA_CLASSIC_GAME_ID, arenaClassicDescriptor, createArenaClassicSetup } from './arenaClassic/descriptor';
import { createArenaClassicClientModule } from './arenaClassic/render';
import { platformer, singleCrossing } from './platformer/descriptor';
import { createPlatformerClient } from './platformer/render';
import type { GameClientModule, GameDescriptor, GameSetup, WorldBounds } from './types';

export { ARENA_CLASSIC_GAME_ID, createArenaClassicSetup };

type ClientFactory<TConfig = unknown> = (config: TConfig) => GameClientModule;

interface RegisteredGame<TConfig = unknown> {
  readonly descriptor: GameDescriptor<TConfig>;
  readonly createClient: ClientFactory<TConfig>;
}

const games = new Map<string, RegisteredGame>();
const versions = new Map<string, RegisteredGame>();

export function registerGame<TConfig>(descriptor: GameDescriptor<TConfig>, createClient: ClientFactory<TConfig>): void {
  const entry = {
    descriptor: descriptor as GameDescriptor<unknown>,
    createClient: createClient as ClientFactory<unknown>,
  };
  versions.set(`${descriptor.id}@${descriptor.version}`, entry);
  if ((games.get(descriptor.id)?.descriptor.version ?? 0) <= descriptor.version) games.set(descriptor.id, entry);
}

// Register built-in games; Floodgate Ferry is first so the main menu defaults to it.
registerGame(singleCrossing, config => createPlatformerClient(config, singleCrossing.version));
registerGame(platformer, createPlatformerClient);
registerGame<Ruleset>(arenaClassicDescriptor, createArenaClassicClientModule);

export function listGameDescriptors(): GameDescriptor[] {
  return [...games.values()].map((entry) => entry.descriptor);
}

export function isGameSnapshotState(
  snapshot: Pick<EngineSnapshot, 'gameId' | 'tick' | 'match' | 'players' | 'gameState'>,
  gameVersion?: number,
): boolean {
  const gameId = snapshot.gameId ?? ARENA_CLASSIC_GAME_ID;
  const entry = gameVersion !== undefined ? versions.get(`${gameId}@${gameVersion}`) : games.get(gameId);
  const validate = entry?.descriptor.isSnapshotState;
  if (validate) return validate(snapshot);
  const raw = snapshot.gameState;
  return raw === undefined || (raw !== null && typeof raw === 'object' && !Array.isArray(raw));
}

function registeredGame(gameId: string, requiredVersion?: number): RegisteredGame {
  const entry = games.get(gameId);
  if (!entry) {
    throw new Error(`Unknown game "${gameId}"`);
  }
  if (requiredVersion !== undefined) {
    const version = versions.get(`${gameId}@${requiredVersion}`);
    if (version) return version;
    throw new Error(`Unsupported game version ${requiredVersion} for "${gameId}" (installed version ${entry.descriptor.version})`);
  }
  return entry;
}

export function getGameDescriptor(gameId: string, requiredVersion?: number): GameDescriptor {
  return registeredGame(gameId, requiredVersion).descriptor;
}

/**
 * Validate a `{ gameId, version, config }` match setup through the registered game's validator.
 * Legacy Arena Classic payloads omitting `setup` can pass `{ ruleset }` via `resolveSetupOrLegacyRuleset`.
 */
export function resolveGameSetup(raw: unknown): GameSetup {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Match setup must be an object');
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.gameId !== 'string' || record.gameId.trim().length === 0) {
    throw new Error('Match setup requires a non-empty gameId');
  }
  if (typeof record.version !== 'number' || !Number.isInteger(record.version) || record.version < 1) {
    throw new Error(`Match setup for "${record.gameId}" requires a positive integer version`);
  }
  const descriptor = getGameDescriptor(record.gameId, record.version);
  const validatedConfig = descriptor.validateConfig(record.config);
  return {
    gameId: descriptor.id,
    version: descriptor.version,
    config: validatedConfig,
  };
}

/**
 * Resolve either an explicit `{ gameId, version, config }` setup or an implicit legacy Arena Classic `ruleset`.
 */
export function resolveSetupOrLegacyRuleset(setupRaw: unknown, legacyRulesetRaw: unknown): GameSetup {
  if (setupRaw !== undefined) {
    return resolveGameSetup(setupRaw);
  }
  const descriptor = getGameDescriptor(ARENA_CLASSIC_GAME_ID);
  return {
    gameId: descriptor.id,
    version: descriptor.version,
    config: descriptor.validateConfig(legacyRulesetRaw),
  };
}

/** Normalize wire/file data once. Older Arena archives carried their config under "ruleset". */
export function readMatchSetup(rawSetup: unknown, rawRuleset: unknown): { setup: GameSetup; ruleset?: Ruleset } {
  const setup = resolveSetupOrLegacyRuleset(rawSetup, rawRuleset);
  if (setup.gameId === ARENA_CLASSIC_GAME_ID) {
    const ruleset = setup.config as Ruleset; // Validated by arenaClassicDescriptor above.
    if (rawSetup !== undefined && rawRuleset !== undefined &&
        stableJson(arenaClassicDescriptor.validateConfig(rawRuleset)) !== stableJson(ruleset)) {
      throw new Error('Arena Classic setup conflicts with ruleset');
    }
    return { setup, ruleset };
  }
  return { setup };
}

export function resolveSetupTickRate(setup: GameSetup): number {
  const game = getGameDescriptor(setup.gameId, setup.version);
  return game.resolveTickRate?.(setup.config) ?? game.tickRate;
}

export function resolveSetupWorldBounds(setup: GameSetup): WorldBounds {
  const descriptor = getGameDescriptor(setup.gameId, setup.version);
  return descriptor.resolveWorldBounds(setup.config);
}

export function createGameClientModule(setup: GameSetup): GameClientModule {
  return registeredGame(setup.gameId, setup.version).createClient(setup.config);
}

/** Deterministic SHA-256 of canonical JSON for a validated `{ gameId, version, config }` match setup. */
export async function hashGameSetup(setup: GameSetup): Promise<string> {
  const validated = resolveGameSetup(setup);
  return sha256Hex(stableJson(validated));
}
