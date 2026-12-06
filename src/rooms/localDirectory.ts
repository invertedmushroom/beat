import { isRoomInfo, type RoomChatMessage, type RoomDirectory, type RoomInfo, type RoomSignal } from './directory';
import {
  consumeRateLimitToken,
  MAX_CHAT_TEXT_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_ROOM_NAME_LENGTH,
  sanitizeChatText,
  validateSafeName,
  type RateLimitBucket,
} from '../../spacetimedb/src/textModeration';
import { createId } from '../utils/ids';

const ROOMS_KEY = 'beat:rooms:v1';
const SIGNALS_KEY = 'beat:signals:v1';
const CHANNEL_NAME = 'beat-directory-v1';
const ROOM_TTL_MS = 8_000;
const SIGNAL_TTL_MS = 120_000;

type ChannelMessage =
  | { type: 'rooms' }
  | { type: 'signal'; signal: RoomSignal }
  | { type: 'chat'; message: RoomChatMessage };

export class LocalRoomDirectory implements RoomDirectory {
  private readonly channel = new BroadcastChannel(CHANNEL_NAME);
  private readonly roomListeners = new Set<(rooms: RoomInfo[]) => void>();
  private readonly signalListeners = new Map<string, Set<(signal: RoomSignal) => void>>();
  private readonly chatListeners = new Map<string, Set<(message: RoomChatMessage) => void>>();
  private readonly chatRateBuckets = new Map<string, RateLimitBucket>();
  private readonly seenSignals = new Set<string>();
  private readonly seenChatMessages = new Set<string>();
  private readonly pollHandle: number;

  constructor() {
    this.channel.addEventListener('message', (event: MessageEvent<ChannelMessage>) => {
      if (event.data.type === 'rooms') {
        this.emitRooms();
      } else if (event.data.type === 'chat') {
        this.dispatchChat(event.data.message);
      } else {
        this.dispatchSignal(event.data.signal);
      }
    });
    this.pollHandle = window.setInterval(() => {
      this.prune();
      this.emitRooms();
      this.pollSignals();
    }, 1_000);
  }

  advertiseRoom(room: RoomInfo): void {
    const cleanName = validateSafeName(room.name, MAX_ROOM_NAME_LENGTH, 'name');
    const cleanHostName = room.hostDisplayName
      ? validateSafeName(room.hostDisplayName, MAX_DISPLAY_NAME_LENGTH, 'displayName')
      : undefined;
    const rooms = this.readRooms().filter((candidate) => candidate.roomId !== room.roomId);
    rooms.push({ ...room, name: cleanName, hostDisplayName: cleanHostName, lastHeartbeat: Date.now() });
    this.writeRooms(rooms);
    this.channel.postMessage({ type: 'rooms' } satisfies ChannelMessage);
    this.emitRooms();
  }

  closeRoom(roomId: string): void {
    this.writeRooms(this.readRooms().filter((room) => room.roomId !== roomId));
    this.channel.postMessage({ type: 'rooms' } satisfies ChannelMessage);
    this.emitRooms();
  }

  listRooms(): RoomInfo[] {
    return this.activeRooms();
  }

  refreshRooms(): void {
    this.prune();
    this.emitRooms();
    this.pollSignals();
  }

  subscribeRooms(listener: (rooms: RoomInfo[]) => void): () => void {
    this.roomListeners.add(listener);
    listener(this.activeRooms());
    return () => this.roomListeners.delete(listener);
  }

  sendChat(roomId: string, peerId: string, displayName: string, text: string): void {
    const nowMs = Date.now();
    const limit = consumeRateLimitToken(this.chatRateBuckets.get(peerId), nowMs);
    if (!limit.allowed) {
      throw new Error(`Slow down — try again in ${Math.ceil(limit.retryAfterMs / 1000)}s`);
    }
    const { text: sanitized } = sanitizeChatText(text, MAX_CHAT_TEXT_LENGTH);
    this.chatRateBuckets.set(peerId, limit.next);
    const message: RoomChatMessage = {
      messageId: createId('chat'),
      roomId,
      fromPeerId: peerId,
      displayName: displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) || 'Player',
      text: sanitized,
      sentAtMs: nowMs,
    };
    this.channel.postMessage({ type: 'chat', message } satisfies ChannelMessage);
    this.dispatchChat(message);
  }

  subscribeChat(roomId: string, listener: (message: RoomChatMessage) => void): () => void {
    const listeners = this.chatListeners.get(roomId) ?? new Set();
    listeners.add(listener);
    this.chatListeners.set(roomId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.chatListeners.delete(roomId);
      }
    };
  }

  sendSignal(signal: RoomSignal): void {
    const signals = this.readSignals().filter((candidate) => candidate.signalId !== signal.signalId);
    signals.push(signal);
    this.writeSignals(signals);
    this.channel.postMessage({ type: 'signal', signal } satisfies ChannelMessage);
    this.dispatchSignal(signal);
  }

  subscribeSignals(peerId: string, listener: (signal: RoomSignal) => void): () => void {
    const listeners = this.signalListeners.get(peerId) ?? new Set();
    listeners.add(listener);
    this.signalListeners.set(peerId, listeners);
    this.pollSignals();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.signalListeners.delete(peerId);
      }
    };
  }

  destroy(): void {
    window.clearInterval(this.pollHandle);
    this.channel.close();
    this.roomListeners.clear();
    this.signalListeners.clear();
    this.chatListeners.clear();
  }

  private dispatchChat(message: RoomChatMessage): void {
    if (this.seenChatMessages.has(message.messageId)) {
      return;
    }
    const listeners = this.chatListeners.get(message.roomId);
    if (!listeners) {
      return;
    }
    this.seenChatMessages.add(message.messageId);
    for (const listener of listeners) {
      listener(message);
    }
  }

  private emitRooms(): void {
    const rooms = this.activeRooms();
    for (const listener of this.roomListeners) {
      listener(rooms);
    }
  }

  private dispatchSignal(signal: RoomSignal): void {
    if (this.seenSignals.has(signal.signalId)) {
      return;
    }
    const listeners = this.signalListeners.get(signal.toPeerId);
    if (!listeners) {
      return;
    }
    this.seenSignals.add(signal.signalId);
    for (const listener of listeners) {
      listener(signal);
    }
  }

  private pollSignals(): void {
    for (const signal of this.readSignals()) {
      this.dispatchSignal(signal);
    }
  }

  private prune(): void {
    const now = Date.now();
    this.writeRooms(this.readRooms().filter((room) => room.status !== 'closed' && now - room.lastHeartbeat < ROOM_TTL_MS));
    this.writeSignals(this.readSignals().filter((signal) => now - signal.createdAt < SIGNAL_TTL_MS));
  }

  private activeRooms(): RoomInfo[] {
    const now = Date.now();
    return this.readRooms()
      .filter((room) => room.status !== 'closed' && now - room.lastHeartbeat < ROOM_TTL_MS)
      .sort(compareRooms);
  }

  private readRooms(): RoomInfo[] {
    const rooms = readJson<RoomInfo[]>(ROOMS_KEY, []);
    return Array.isArray(rooms) ? rooms.filter(isRoomInfo) : [];
  }

  private writeRooms(rooms: RoomInfo[]): void {
    window.localStorage.setItem(ROOMS_KEY, JSON.stringify(rooms));
  }

  private readSignals(): RoomSignal[] {
    return readJson<RoomSignal[]>(SIGNALS_KEY, []);
  }

  private writeSignals(signals: RoomSignal[]): void {
    window.localStorage.setItem(SIGNALS_KEY, JSON.stringify(signals));
  }
}

function compareRooms(a: RoomInfo, b: RoomInfo): number {
  return b.createdAt - a.createdAt || a.name.localeCompare(b.name) || a.roomId.localeCompare(b.roomId);
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
