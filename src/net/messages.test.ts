import { describe, expect, it } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import type { RoomInfo } from '../rooms/directory';
import { decodeClientMessage, decodeHostMessage, encodeMessage } from './messages';

function roomInfo(overrides: Partial<RoomInfo> = {}): RoomInfo {
  return {
    roomId: 'room_1',
    hostPeerId: 'peer_host',
    name: 'Room',
    gameId: 'arena-classic', gameVersion: 1,
    rulesetId: 'rules',
    rulesetHash: 'rules_hash',
    contentHash: 'content_hash',
    mapBundleId: 'map',
    playerCount: 1,
    maxPlayers: 4,
    transport: 'webrtc',
    status: 'open',
    createdAt: 1,
    lastHeartbeat: 1,
    ...overrides,
  };
}

describe('net message decoding guards', () => {
  it('accepts valid client hello and rejects blank display names', () => {
    const hello = { type: 'hello', displayName: 'Player', snapshotWireVersion: 4 } as const;
    expect(decodeClientMessage(encodeMessage(hello))).toEqual(hello);
    expect(decodeClientMessage(JSON.stringify({ ...hello, displayName: '' }))).toBeUndefined();
    for (const snapshotWireVersion of [undefined, 3, 5]) {
      expect(decodeClientMessage(JSON.stringify({ ...hello, snapshotWireVersion }))).toBeUndefined();
    }
  });

  it('accepts client leave messages', () => {
    expect(decodeClientMessage(encodeMessage({ type: 'leave' }))).toEqual({ type: 'leave' });
  });

  it('validates quick-chat messages against the closed preset allowlist', () => {
    const clientMsg = { type: 'quick-chat', presetId: 'switch' } as const;
    expect(decodeClientMessage(encodeMessage(clientMsg))).toEqual(clientMsg);
    expect(decodeClientMessage(JSON.stringify({ type: 'quick-chat', presetId: 'free-text' }))).toBeUndefined();

    const hostMsg = {
      type: 'quick-chat',
      messageId: 'qchat_1',
      fromPeerId: 'peer_1',
      displayName: 'Pilot',
      presetId: 'gg',
      sentAtMs: 1234,
    } as const;
    expect(decodeHostMessage(encodeMessage(hostMsg))).toEqual(hostMsg);
    expect(decodeHostMessage(JSON.stringify({ ...hostMsg, presetId: 'nope' }))).toBeUndefined();
    expect(decodeHostMessage(JSON.stringify({ ...hostMsg, displayName: '   ' }))).toBeUndefined();
  });

  it('accepts valid client input and rejects malformed payloads', () => {
    expect(
      decodeClientMessage(
        JSON.stringify({
          type: 'input',
          input: {
            sequence: 1,
            moveX: 0,
            moveY: 1,
            aimDx: 1,
            aimDy: 0,
            castSlots: [],
            slotPresses: [0],
            slotReleases: [],
            sampledAtMs: 12,
          },
        }),
      ),
    ).toBeTruthy();

    expect(
      decodeClientMessage(
        JSON.stringify({
          type: 'input',
          input: {
            sequence: '1',
            moveX: 0,
            moveY: 1,
            aimDx: 1,
            aimDy: 0,
            castSlots: [],
            slotPresses: [],
            slotReleases: [],
            sampledAtMs: 12,
          },
        }),
      ),
    ).toBeUndefined();
  });

  it('accepts welcome messages with a valid room shape', () => {
    const ruleset = createDefaultRuleset();
    const welcome = {
      type: 'welcome' as const,
      snapshotWireVersion: 4,
      playerId: 'player_1',
      room: roomInfo(),
      ruleset,
    };
    expect(decodeHostMessage(JSON.stringify(welcome))).toEqual(welcome);
    expect(decodeHostMessage(JSON.stringify({ ...welcome, snapshotWireVersion: 3 }))).toBeUndefined();
  });

  it('rejects welcome messages when room payload is malformed', () => {
    const ruleset = createDefaultRuleset();
    const malformed = {
      type: 'welcome',
      snapshotWireVersion: 4,
      playerId: 'player_1',
      room: {
        ...roomInfo(),
        maxPlayers: '4',
      },
      ruleset,
    };
    expect(decodeHostMessage(JSON.stringify(malformed))).toBeUndefined();
  });
});
