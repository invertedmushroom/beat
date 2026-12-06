import { expect, it, vi } from 'vitest';
import type { RoomSignal } from './directory';
import { LocalRoomDirectory } from './localDirectory';

it('delivers an offer received between host sessions once the successor subscribes', () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    setInterval, clearInterval,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const directory = new LocalRoomDirectory();
  try {
    const offer: RoomSignal = {
      signalId: 'offer-1', roomId: 'room', fromPeerId: 'follower', toPeerId: 'successor',
      kind: 'offer', payload: {}, createdAt: Date.now(),
    };
    directory.sendSignal(offer);
    directory.refreshRooms();
    const listener = vi.fn();
    directory.subscribeSignals('successor', listener);
    directory.refreshRooms();
    expect(listener).toHaveBeenCalledExactlyOnceWith(offer);
  } finally {
    directory.destroy();
    vi.unstubAllGlobals();
  }
});

it('masks disallowed chat words, rate-limits bursts, and rejects disallowed room names locally', () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    setInterval, clearInterval,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const directory = new LocalRoomDirectory();
  try {
    const received: Array<{ displayName: string; text: string }> = [];
    directory.subscribeChat('room-1', (message) => {
      received.push({ displayName: message.displayName, text: message.text });
    });

    directory.sendChat('room-1', 'peer-a', 'Pilot', 'watch out, fuck!');
    directory.sendChat('room-1', 'peer-a', 'Pilot', 'two');
    directory.sendChat('room-1', 'peer-a', 'Pilot', 'three');
    expect(() => directory.sendChat('room-1', 'peer-a', 'Pilot', 'four')).toThrow(/Slow down/);
    expect(received).toEqual([
      { displayName: 'Pilot', text: 'watch out, ***!' },
      { displayName: 'Pilot', text: 'two' },
      { displayName: 'Pilot', text: 'three' },
    ]);

    expect(() => directory.advertiseRoom({
      roomId: 'r-bad',
      hostPeerId: 'peer-a',
      hostDisplayName: 'Pilot',
      name: 'Bad Fuck Room',
      gameId: 'arena-classic',
      gameVersion: 1,
      rulesetId: 'default',
      rulesetHash: 'h',
      contentHash: 'c',
      mapBundleId: 'm',
      playerCount: 1,
      maxPlayers: 4,
      transport: 'webrtc',
      status: 'open',
      createdAt: 1,
      lastHeartbeat: 1,
    })).toThrow(/disallowed/);
  } finally {
    directory.destroy();
    vi.unstubAllGlobals();
  }
});
