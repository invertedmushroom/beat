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
