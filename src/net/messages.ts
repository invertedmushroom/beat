import type { EngineTickTiming, MatchConfigSource, PlayerInput } from '../engine/protocol';
import { readMatchSetup } from '../games/registry';
import { hasValidRoomCounters } from '../rooms/roomCounter';
import type { RoomInfo } from '../rooms/directory';
import { SNAPSHOT_WIRE_VERSION } from './snapshotBinary';

const MAX_DISPLAY_NAME_LENGTH = 24;
const MAX_REDUNDANT_INPUTS = 64;
const MAX_INPUT_EVENTS = 16;

export type ClientToHostMessage =
  | { type: 'hello'; displayName: string; snapshotWireVersion: typeof SNAPSHOT_WIRE_VERSION }
  | { type: 'input'; input: PlayerInput; redundantInputs?: PlayerInput[] }
  | { type: 'ping'; sentAtMs: number }
  | { type: 'snapshot-ack'; tick: number }
  | { type: 'leave' };

export type HostToClientMessage =
  | ({ type: 'welcome'; playerId: string; room: RoomInfo; snapshotWireVersion: typeof SNAPSHOT_WIRE_VERSION } & MatchConfigSource)
  | { type: 'notice'; message: string }
  | { type: 'host-closed' }
  | { type: 'timing'; timing: EngineTickTiming }
  | { type: 'pong'; sentAtMs: number; receivedAtMs: number; serverSentAtMs?: number; timing?: EngineTickTiming };

export function encodeMessage(message: ClientToHostMessage | HostToClientMessage): string {
  if (message.type === 'welcome') {
    const { ruleset, setup, ...header } = message;
    return JSON.stringify({ ...header, ...(setup ? { setup } : { ruleset }) });
  }
  return JSON.stringify(message);
}

export function decodeClientMessage(raw: string): ClientToHostMessage | undefined {
  return decodeMessage<ClientToHostMessage>(raw, isClientMessage);
}

export function decodeHostMessage(raw: string, onInvalidSetup?: (reason: string) => void): HostToClientMessage | undefined {
  const message = decodeMessage<HostToClientMessage>(raw, isHostMessage);
  if (message?.type !== 'welcome') return message;
  try {
    const { ruleset, setup } = readMatchSetup(message.setup, message.ruleset);
    if (message.setup === undefined && ruleset) return { ...message, ruleset };
    return { ...message, setup, ruleset };
  } catch (error) {
    onInvalidSetup?.(error instanceof Error ? error.message : 'Invalid match setup');
    return undefined;
  }
}

function decodeMessage<T>(raw: string, validate: (value: unknown) => value is T): T | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return validate(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isClientMessage(value: unknown): value is ClientToHostMessage {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'hello':
      return typeof value.displayName === 'string' && value.displayName.trim().length > 0 && value.displayName.length <= MAX_DISPLAY_NAME_LENGTH &&
        value.snapshotWireVersion === SNAPSHOT_WIRE_VERSION;
    case 'ping':
      return isFiniteNumber(value.sentAtMs);
    case 'leave':
      return true;
    case 'snapshot-ack':
      return Number.isSafeInteger(value.tick) && (value.tick as number) >= -1 && (value.tick as number) < 0xffffffff;
    case 'input':
      if (!isPlayerInput(value.input)) {
        return false;
      }
      if (value.redundantInputs === undefined) {
        return true;
      }
      return (
        Array.isArray(value.redundantInputs) &&
        value.redundantInputs.length <= MAX_REDUNDANT_INPUTS &&
        value.redundantInputs.every((entry) => isPlayerInput(entry))
      );
    default:
      return false;
  }
}

function isHostMessage(value: unknown): value is HostToClientMessage {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'welcome':
      return typeof value.playerId === 'string' && value.playerId.length > 0 && isRoomInfoLike(value.room) && (isRecord(value.setup) || isRecord(value.ruleset)) &&
        value.snapshotWireVersion === SNAPSHOT_WIRE_VERSION;
    case 'notice':
      return typeof value.message === 'string';
    case 'host-closed':
      return true;
    case 'timing':
      return isTickTiming(value.timing);
    case 'pong':
      return isFiniteNumber(value.sentAtMs) && isFiniteNumber(value.receivedAtMs) &&
        (value.serverSentAtMs === undefined || (isFiniteNumber(value.serverSentAtMs) && value.serverSentAtMs >= value.receivedAtMs)) &&
        (value.timing === undefined || isTickTiming(value.timing));
    default:
      return false;
  }
}

function isPlayerInput(value: unknown): value is PlayerInput {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isSafeInteger(value.sequence) &&
    value.sequence >= 0 &&
    isFiniteNumber(value.moveX) &&
    isFiniteNumber(value.moveY) &&
    isFiniteNumber(value.aimDx) &&
    isFiniteNumber(value.aimDy) &&
    isInputEventArray(value.castSlots) &&
    isInputEventArray(value.slotPresses) &&
    isInputEventArray(value.slotReleases) &&
    isFiniteNumber(value.sampledAtMs)
  );
}

function isRoomInfoLike(value: unknown): value is RoomInfo {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.roomId === 'string' &&
    typeof value.hostPeerId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.rulesetId === 'string' &&
    typeof value.rulesetHash === 'string' &&
    typeof value.contentHash === 'string' &&
    typeof value.mapBundleId === 'string' &&
    hasValidRoomCounters(value) &&
    isSafeInteger(value.playerCount) &&
    isSafeInteger(value.maxPlayers) &&
    value.transport === 'webrtc' &&
    (value.status === 'open' || value.status === 'full' || value.status === 'migrating' || value.status === 'closed') &&
    isFiniteNumber(value.createdAt) &&
    isFiniteNumber(value.lastHeartbeat)
  );
}

function isInputEventArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= MAX_INPUT_EVENTS && value.every((entry) => isSafeInteger(entry) && entry >= 0 && entry <= 3);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isTickTiming(value: unknown): value is EngineTickTiming {
  return isRecord(value) && isSafeInteger(value.tick) && value.tick >= 0 && isFiniteNumber(value.nextTickAtMs) &&
    isFiniteNumber(value.intervalMs) && value.intervalMs >= 1 && value.intervalMs <= 1_000;
}
