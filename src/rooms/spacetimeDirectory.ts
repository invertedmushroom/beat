import { DbConnection, tables, type SubscriptionHandle } from '../module_bindings';
import type { HostedRoom, HostedRoomChat, HostedRoomPeer, HostedRoomSignal } from '../module_bindings/types';
import { isRoomInfo } from './directory';
import type { PeerTelemetry, RoomChatMessage, RoomDirectory, RoomInfo, RoomPeerCandidate, RoomSignal, RoomStatus, SignalKind } from './directory';
import { createId } from '../utils/ids';

import { readRoomCounter, wireRoomCounter, type RoomCounter } from './roomCounter';

const TOKEN_KEY_PREFIX = 'beat:stdb-token:';
const ROOM_TTL_MS = 10_000;
const MIGRATING_ROOM_TTL_MS = 14_000;

export type SpacetimeRoomDirectoryConfig = {
  uri: string;
  database: string;
};

export class SpacetimeRoomDirectory implements RoomDirectory {
  private readonly roomListeners = new Set<(rooms: RoomInfo[]) => void>();
  private readonly peerListeners = new Map<string, Set<(peers: RoomPeerCandidate[]) => void>>();
  private readonly peerSubscriptions = new Map<string, SubscriptionHandle>();
  private readonly peersByRoom = new Map<string, Map<string, RoomPeerCandidate>>();
  private readonly signalListeners = new Map<string, Set<(signal: RoomSignal) => void>>();
  private readonly signalSubscriptions = new Map<string, SubscriptionHandle>();
  private readonly chatListeners = new Map<string, Set<(message: RoomChatMessage) => void>>();
  private readonly chatSubscriptions = new Map<string, SubscriptionHandle>();
  private readonly hostedRooms = new Map<string, RoomInfo>();
  private readonly rooms = new Map<string, RoomInfo>();
  private readonly seenSignals = new Set<string>();
  private readonly seenChatMessages = new Set<string>();
  private ready: Promise<DbConnection>;
  private connection?: DbConnection;
  private connectionActive = false;
  private roomSubscription?: SubscriptionHandle;
  private pruneHandle?: number;
  private destroyed = false;

  constructor(private readonly config: SpacetimeRoomDirectoryConfig) {
    this.ready = this.connect();
    this.ready.catch((error: unknown) => console.warn('SpacetimeDB directory connection failed', error));
    this.pruneHandle = window.setInterval(() => {
      void this.ensureConnectedAndRefresh();
    }, 30_000);
  }

  async advertiseRoom(room: RoomInfo): Promise<void> {
    this.hostedRooms.set(room.roomId, room);
    await this.withConnection((connection) => this.publishRoom(connection, room));
  }

  async heartbeatRoom(
    roomId: string,
    playerCount: number,
    status: RoomStatus,
    fencingToken: RoomCounter,
    currentTick: number,
  ): Promise<void> {
    await this.withConnection((connection) =>
      connection.reducers.heartbeatHostedRoom({
        roomId,
        playerCount,
        status,
        fencingToken: readRoomCounter(fencingToken),
        currentTick: Math.max(0, Math.floor(currentTick)),
      }),
    );
  }

  private async publishRoom(connection: DbConnection, room: RoomInfo): Promise<void> {
    // This reducer is an owner-checked upsert. It also restores a lease swept
    // while this tab was suspended, even if the STDB transport stayed connected.
    await connection.reducers.createHostedRoom({
      roomId: room.roomId,
      hostPeerId: room.hostPeerId,
      hostDisplayName: room.hostDisplayName?.trim() || 'Host',
      name: room.name,
      gameId: room.gameId,
      gameVersion: room.gameVersion,
      rulesetId: room.rulesetId,
      rulesetHash: room.rulesetHash,
      contentHash: room.contentHash,
      mapBundleId: room.mapBundleId,
      playerCount: room.playerCount,
      maxPlayers: room.maxPlayers,
      transport: room.transport,
      status: room.status,
      fencingToken: toReducerToken(room.fencingToken),
    });
  }

  async closeRoom(roomId: string, fencingToken?: RoomCounter): Promise<void> {
    const token = toReducerToken(fencingToken ?? this.hostedRooms.get(roomId)?.fencingToken);
    this.hostedRooms.delete(roomId);
    await this.withConnection((connection) => connection.reducers.closeHostedRoom({ roomId, fencingToken: token }));
    this.rooms.delete(roomId);
    this.emitRooms();
  }

  listRooms(): RoomInfo[] {
    return activeRooms([...this.rooms.values()]);
  }

  async refreshRooms(): Promise<void> {
    await this.ensureConnectedAndRefresh();
  }

  private async ensureConnectedAndRefresh(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    if (!this.connectionActive) {
      this.reconnect();
    }
    this.emitRoomsFromCache();
    await this.withConnection(async (connection) => {
      await connection.reducers.pruneHostedRooms({});
      await this.reAdvertiseHostedRooms(connection);
    });
  }

  subscribeRooms(listener: (rooms: RoomInfo[]) => void): () => void {
    this.roomListeners.add(listener);
    listener(this.listRooms());
    return () => this.roomListeners.delete(listener);
  }

  subscribeRoomPeers(roomId: string, listener: (peers: RoomPeerCandidate[]) => void): () => void {
    const listeners = this.peerListeners.get(roomId) ?? new Set<(peers: RoomPeerCandidate[]) => void>();
    listeners.add(listener);
    this.peerListeners.set(roomId, listeners);
    void this.ensurePeerSubscription(roomId);
    listener(this.listPeers(roomId));
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) {
        return;
      }
      this.peerListeners.delete(roomId);
      const subscription = this.peerSubscriptions.get(roomId);
      if (subscription && !subscription.isEnded()) {
        subscription.unsubscribe();
      }
      this.peerSubscriptions.delete(roomId);
      this.peersByRoom.delete(roomId);
    };
  }

  async requestJoinRoom(roomId: string, peerId: string, displayName: string): Promise<void> {
    await this.withConnection((connection) =>
      connection.reducers.requestJoinHostedRoom({
        roomId,
        peerId,
        displayName,
      }),
    );
  }

  async reportPeerTelemetry(roomId: string, peerId: string, telemetry: PeerTelemetry): Promise<void> {
    await this.withConnection((connection) =>
      connection.reducers.reportPeerTelemetry({
        roomId,
        peerId,
        highestAckedTick: Math.max(0, Math.floor(telemetry.highestAckedTick)),
        meanRttMs: Math.max(0, Math.min(65535, Math.round(telemetry.meanRttMs))),
        isMobile: telemetry.isMobile,
        batteryLevelPct: Math.max(0, Math.min(100, Math.round(telemetry.batteryLevelPct))),
        workerActive: telemetry.workerActive,
      }),
    );
  }

  async initiateHostMigration(roomId: string, finalTick: number, fencingToken?: RoomCounter, intent?: 'leave'): Promise<void> {
    const token = toReducerToken(fencingToken ?? this.hostedRooms.get(roomId)?.fencingToken);
    const args = { roomId, finalTick: Math.max(0, Math.floor(finalTick)), fencingToken: token };
    await this.withConnection(({ reducers }) => intent === 'leave'
      ? reducers.passHostingAndLeave(args)
      : reducers.initiateHostMigration(args));
    this.hostedRooms.delete(roomId);
  }

  async claimHostAuthority(roomId: string, newHostPeerId: string, expectedEpoch: RoomCounter): Promise<void> {
    await this.withConnection((connection) =>
      connection.reducers.claimHostAuthority({
        roomId,
        newHostPeerId,
        expectedEpoch: readRoomCounter(expectedEpoch),
      }),
    );
  }

  async leaveRoom(roomId: string, peerId: string): Promise<void> {
    await this.withConnection((connection) =>
      connection.reducers.leaveHostedRoom({
        roomId,
        peerId,
      }),
    );
  }

  async sendChat(roomId: string, peerId: string, _displayName: string, text: string): Promise<void> {
    if (!this.connectionActive) {
      throw new Error('Chat directory disconnected');
    }
    const messageId = createId('chat');
    // Never auto-retry on disconnect / UnknownCallResultError to avoid duplicate messages.
    await this.withConnection((connection) =>
      connection.reducers.sendHostedRoomChat({
        messageId,
        roomId,
        peerId,
        text,
      }),
    );
  }

  subscribeChat(roomId: string, listener: (message: RoomChatMessage) => void): () => void {
    const listeners = this.chatListeners.get(roomId) ?? new Set<(message: RoomChatMessage) => void>();
    listeners.add(listener);
    this.chatListeners.set(roomId, listeners);
    void this.ensureChatSubscription(roomId);
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) {
        return;
      }
      this.chatListeners.delete(roomId);
      const subscription = this.chatSubscriptions.get(roomId);
      if (subscription && !subscription.isEnded()) {
        subscription.unsubscribe();
      }
      this.chatSubscriptions.delete(roomId);
    };
  }

  async sendSignal(signal: RoomSignal): Promise<void> {
    await this.withConnection(async (connection) => {
      if (signal.kind === 'answer') {
        await connection.reducers.acceptJoinHostedRoom({
          roomId: signal.roomId,
          peerId: signal.toPeerId,
          fencingToken: toReducerToken(signal.fencingToken ?? this.hostedRooms.get(signal.roomId)?.fencingToken),
        });
      }
      await connection.reducers.sendHostedRoomSignal({
        signalId: signal.signalId,
        roomId: signal.roomId,
        fromPeerId: signal.fromPeerId,
        toPeerId: signal.toPeerId,
        signalKind: signal.kind,
        payloadJson: JSON.stringify(signal.payload),
      });
    });
  }

  subscribeSignals(peerId: string, listener: (signal: RoomSignal) => void): () => void {
    const listeners = this.signalListeners.get(peerId) ?? new Set<(signal: RoomSignal) => void>();
    listeners.add(listener);
    this.signalListeners.set(peerId, listeners);
    void this.ensureSignalSubscription(peerId);
    this.dispatchCachedSignals(peerId);

    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) {
        return;
      }
      this.signalListeners.delete(peerId);
      const subscription = this.signalSubscriptions.get(peerId);
      if (subscription && !subscription.isEnded()) {
        subscription.unsubscribe();
      }
      this.signalSubscriptions.delete(peerId);
    };
  }

  destroy(): void {
    this.destroyed = true;
    if (this.pruneHandle !== undefined) {
      window.clearInterval(this.pruneHandle);
      this.pruneHandle = undefined;
    }
    for (const subscription of this.signalSubscriptions.values()) {
      if (!subscription.isEnded()) {
        subscription.unsubscribe();
      }
    }
    for (const subscription of this.peerSubscriptions.values()) {
      if (!subscription.isEnded()) {
        subscription.unsubscribe();
      }
    }
    for (const subscription of this.chatSubscriptions.values()) {
      if (!subscription.isEnded()) {
        subscription.unsubscribe();
      }
    }
    if (this.roomSubscription && !this.roomSubscription.isEnded()) {
      this.roomSubscription.unsubscribe();
    }
    this.connection?.disconnect();
    this.roomListeners.clear();
    this.peerListeners.clear();
    this.peerSubscriptions.clear();
    this.peersByRoom.clear();
    this.signalListeners.clear();
    this.signalSubscriptions.clear();
    this.chatListeners.clear();
    this.chatSubscriptions.clear();
  }

  private connect(): Promise<DbConnection> {
    const tokenKey = `${TOKEN_KEY_PREFIX}${this.config.uri}:${this.config.database}`;
    const token = window.localStorage.getItem(tokenKey) ?? undefined;
    let resolveReady!: (connection: DbConnection) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<DbConnection>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const builder = DbConnection.builder()
      .withUri(this.config.uri)
      .withDatabaseName(this.config.database)
      .withToken(token)
      .onConnect((connection, _identity, nextToken) => {
        window.localStorage.setItem(tokenKey, nextToken);
        this.connection = connection;
        this.connectionActive = true;
        this.installRoomCallbacks(connection);
        this.installPeerCallbacks(connection);
        this.installSignalCallbacks(connection);
        this.installChatCallbacks(connection);
        this.roomSubscription = connection
          .subscriptionBuilder()
          .onApplied(() => this.emitRoomsFromCache())
          .onError((ctx) => console.warn('Room subscription failed', ctx.event))
          .subscribe(tables.hostedRoom);
        for (const roomId of this.peerListeners.keys()) {
          void this.ensurePeerSubscription(roomId);
        }
        for (const peerId of this.signalListeners.keys()) {
          void this.ensureSignalSubscription(peerId);
        }
        for (const roomId of this.chatListeners.keys()) {
          void this.ensureChatSubscription(roomId);
        }
        void connection.reducers.pruneHostedRooms({});
        void this.reAdvertiseHostedRooms(connection);
        resolveReady(connection);
      })
      .onConnectError((_ctx, error) => {
        this.connectionActive = false;
        rejectReady(error);
      })
      .onDisconnect(() => {
        this.connectionActive = false;
        for (const subscription of this.signalSubscriptions.values()) {
          if (!subscription.isEnded()) {
            subscription.unsubscribe();
          }
        }
        this.signalSubscriptions.clear();
        for (const subscription of this.peerSubscriptions.values()) {
          if (!subscription.isEnded()) {
            subscription.unsubscribe();
          }
        }
        this.peerSubscriptions.clear();
        for (const subscription of this.chatSubscriptions.values()) {
          if (!subscription.isEnded()) {
            subscription.unsubscribe();
          }
        }
        this.chatSubscriptions.clear();
        if (this.roomSubscription && !this.roomSubscription.isEnded()) {
          this.roomSubscription.unsubscribe();
        }
        this.roomSubscription = undefined;
      });

    const connection = builder.build();
    this.connection = connection;
    return ready;
  }

  private reconnect(): void {
    if (this.destroyed) {
      return;
    }
    try {
      this.connection?.disconnect();
    } catch {
      // ignore — connection may already be dead
    }
    this.connection = undefined;
    this.connectionActive = false;
    this.ready = this.connect();
    this.ready.catch((error: unknown) => console.warn('SpacetimeDB directory reconnect failed', error));
  }

  private async reAdvertiseHostedRooms(connection: DbConnection): Promise<void> {
    for (const room of this.hostedRooms.values()) {
      try {
        await this.publishRoom(connection, room);
      } catch (error) {
        // Authority may have been revoked via migration; stop trying to re-advertise if rejected.
        this.hostedRooms.delete(room.roomId);
        console.warn('Re-advertise hosted room failed', room.roomId, error);
      }
    }
  }

  private installRoomCallbacks(connection: DbConnection): void {
    connection.db.hostedRoom.onInsert((_ctx, row) => {
      this.storeRoom(row);
    });
    connection.db.hostedRoom.onUpdate((_ctx, _oldRow, row) => {
      this.storeRoom(row);
    });
    connection.db.hostedRoom.onDelete((_ctx, row) => {
      this.rooms.delete(row.roomId);
      this.emitRooms();
    });
  }

  private installPeerCallbacks(connection: DbConnection): void {
    connection.db.hostedRoomPeer.onInsert((_ctx, row) => {
      this.storePeer(row);
    });
    connection.db.hostedRoomPeer.onUpdate((_ctx, _oldRow, row) => {
      this.storePeer(row);
    });
    connection.db.hostedRoomPeer.onDelete((_ctx, row) => {
      const roomPeers = this.peersByRoom.get(row.roomId);
      if (roomPeers) {
        roomPeers.delete(row.peerId);
        this.emitPeers(row.roomId);
      }
    });
  }

  private installSignalCallbacks(connection: DbConnection): void {
    connection.db.hostedRoomSignal.onInsert((_ctx, row) => {
      this.dispatchSignalRow(row);
    });
  }

  private installChatCallbacks(connection: DbConnection): void {
    connection.db.hostedRoomChat.onInsert((_ctx, row) => {
      this.dispatchChatRow(row);
    });
  }

  private async ensureChatSubscription(roomId: string): Promise<void> {
    if (this.chatSubscriptions.has(roomId)) {
      return;
    }
    const connection = await this.ready;
    if (this.destroyed || this.chatSubscriptions.has(roomId) || !this.chatListeners.has(roomId)) {
      return;
    }
    const subscription = connection
      .subscriptionBuilder()
      .onError((ctx) => console.warn(`Chat subscription failed for ${roomId}`, ctx.event))
      .subscribe(tables.hostedRoomChat.where((row) => row.roomId.eq(roomId)));
    this.chatSubscriptions.set(roomId, subscription);
  }

  private async ensurePeerSubscription(roomId: string): Promise<void> {
    if (this.peerSubscriptions.has(roomId)) {
      return;
    }
    const connection = await this.ready;
    if (this.destroyed || this.peerSubscriptions.has(roomId) || !this.peerListeners.has(roomId)) {
      return;
    }
    const subscription = connection
      .subscriptionBuilder()
      .onApplied(() => this.emitPeersFromCache(roomId))
      .onError((ctx) => console.warn(`Peer subscription failed for ${roomId}`, ctx.event))
      .subscribe(tables.hostedRoomPeer.where((row) => row.roomId.eq(roomId)));
    this.peerSubscriptions.set(roomId, subscription);
  }

  private async ensureSignalSubscription(peerId: string): Promise<void> {
    if (this.signalSubscriptions.has(peerId)) {
      return;
    }
    const connection = await this.ready;
    if (this.destroyed || this.signalSubscriptions.has(peerId) || !this.signalListeners.has(peerId)) {
      return;
    }
    const subscription = connection
      .subscriptionBuilder()
      .onApplied(() => this.dispatchCachedSignals(peerId))
      .onError((ctx) => console.warn(`Signal subscription failed for ${peerId}`, ctx.event))
      .subscribe(tables.hostedRoomSignal.where((row) => row.toPeerId.eq(peerId)));
    this.signalSubscriptions.set(peerId, subscription);
  }

  private async withConnection<T>(action: (connection: DbConnection) => T | Promise<T>): Promise<T | undefined> {
    if (this.destroyed) {
      return undefined;
    }
    const connection = await this.ready;
    if (this.destroyed) {
      return undefined;
    }
    return action(connection);
  }

  private storeRoom(row: HostedRoom): void {
    const room = toRoomInfo(row);
    this.rooms.set(room.roomId, room);
    this.emitRooms();
  }

  private storePeer(row: HostedRoomPeer): void {
    const candidate = toPeerCandidate(row);
    let roomPeers = this.peersByRoom.get(candidate.roomId);
    if (!roomPeers) {
      roomPeers = new Map();
      this.peersByRoom.set(candidate.roomId, roomPeers);
    }
    roomPeers.set(candidate.peerId, candidate);
    this.emitPeers(candidate.roomId);
  }

  private listPeers(roomId: string): RoomPeerCandidate[] {
    return [...(this.peersByRoom.get(roomId)?.values() ?? [])];
  }

  private emitPeersFromCache(roomId: string): void {
    if (!this.connection) {
      return;
    }
    const roomPeers = new Map<string, RoomPeerCandidate>();
    for (const row of this.connection.db.hostedRoomPeer.iter()) {
      if (row.roomId === roomId) {
        roomPeers.set(row.peerId, toPeerCandidate(row));
      }
    }
    this.peersByRoom.set(roomId, roomPeers);
    this.emitPeers(roomId);
  }

  private emitPeers(roomId: string): void {
    const listeners = this.peerListeners.get(roomId);
    if (!listeners) {
      return;
    }
    const peers = this.listPeers(roomId);
    for (const listener of listeners) {
      listener(peers);
    }
  }

  private emitRoomsFromCache(): void {
    if (!this.connection) {
      return;
    }
    this.rooms.clear();
    for (const row of this.connection.db.hostedRoom.iter()) {
      this.rooms.set(row.roomId, toRoomInfo(row));
    }
    this.emitRooms();
  }

  private emitRooms(): void {
    const rooms = this.listRooms();
    for (const listener of this.roomListeners) {
      listener(rooms);
    }
  }

  private dispatchCachedSignals(peerId: string): void {
    if (!this.connection) {
      return;
    }
    for (const row of this.connection.db.hostedRoomSignal.iter()) {
      if (row.toPeerId === peerId) {
        this.dispatchSignalRow(row);
      }
    }
  }

  private dispatchSignalRow(row: HostedRoomSignal): void {
    const signal = toRoomSignal(row);
    if (!signal || this.seenSignals.has(signal.signalId)) {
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
  private dispatchChatRow(row: HostedRoomChat): void {
    if (this.seenChatMessages.has(row.messageId)) {
      return;
    }
    const listeners = this.chatListeners.get(row.roomId);
    if (!listeners) {
      return;
    }
    this.seenChatMessages.add(row.messageId);
    if (this.seenChatMessages.size > 500) {
      const oldest = this.seenChatMessages.values().next().value;
      if (oldest !== undefined) this.seenChatMessages.delete(oldest);
    }
    const message: RoomChatMessage = {
      messageId: row.messageId,
      roomId: row.roomId,
      fromPeerId: row.fromPeerId,
      displayName: row.displayName,
      text: row.text,
      sentAtMs: Number(row.sentAt.toMillis()),
    };
    for (const listener of listeners) {
      listener(message);
    }
  }
}

export function toRoomInfo(row: HostedRoom): RoomInfo {
  return {
    roomId: row.roomId,
    hostPeerId: row.hostPeerId,
    hostDisplayName: row.hostDisplayName?.trim() || undefined,
    departedHostPeerId: row.departedHostPeerId.trim() || undefined,
    name: row.name,
    gameId: row.gameId,
    gameVersion: row.gameVersion,
    rulesetId: row.rulesetId,
    rulesetHash: row.rulesetHash,
    contentHash: row.contentHash,
    mapBundleId: row.mapBundleId,
    playerCount: row.playerCount,
    maxPlayers: row.maxPlayers,
    transport: 'webrtc',
    status: toRoomStatus(row.status),
    epoch: wireRoomCounter(row.epoch),
    fencingToken: wireRoomCounter(row.fencingToken),
    freezeTick: row.freezeTick,
    migratingSince: Number(row.migratingSince.toMillis()),
    createdAt: Number(row.createdAt.toMillis()),
    lastHeartbeat: Number(row.lastHeartbeat.toMillis()),
  };
}

function toPeerCandidate(row: HostedRoomPeer): RoomPeerCandidate {
  return {
    peerId: row.peerId,
    roomId: row.roomId,
    displayName: row.displayName,
    state: row.state === 'accepted' ? 'accepted' : 'pending',
    highestAckedTick: row.highestAckedTick,
    meanRttMs: row.meanRttMs,
    isMobile: row.isMobile,
    batteryLevelPct: row.batteryLevelPct,
    workerActive: row.workerActive,
    joinedAt: Number(row.joinedAt.toMillis()),
    updatedAt: Number(row.updatedAt.toMillis()),
  };
}

function toRoomSignal(row: HostedRoomSignal): RoomSignal | undefined {
  if (!isSignalKind(row.signalKind)) {
    return undefined;
  }
  return {
    signalId: row.signalId,
    roomId: row.roomId,
    fromPeerId: row.fromPeerId,
    toPeerId: row.toPeerId,
    kind: row.signalKind,
    payload: parsePayload(row.payloadJson),
    createdAt: Number(row.createdAt.toMillis()),
  };
}

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson) as unknown;
  } catch {
    return undefined;
  }
}

function isSignalKind(value: string): value is SignalKind {
  return value === 'offer' || value === 'answer' || value === 'ice';
}

function toRoomStatus(value: string): RoomStatus {
  if (value === 'full' || value === 'migrating' || value === 'closed') {
    return value;
  }
  return 'open';
}

function activeRooms(rooms: RoomInfo[]): RoomInfo[] {
  const now = Date.now();
  return rooms
    .filter((room) => {
      if (room.status === 'closed' || !isRoomInfo(room)) return false;
      if (room.status === 'migrating') return now - (room.migratingSince ?? room.lastHeartbeat) < MIGRATING_ROOM_TTL_MS;
      return now - room.lastHeartbeat < ROOM_TTL_MS;
    })
    .sort(compareRooms);
}

function toReducerToken(token: RoomCounter | undefined): bigint {
  return readRoomCounter(token ?? 1);
}

function compareRooms(a: RoomInfo, b: RoomInfo): number {
  return b.createdAt - a.createdAt || a.name.localeCompare(b.name) || a.roomId.localeCompare(b.roomId);
}
