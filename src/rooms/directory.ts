import { hasValidRoomCounters, type RoomCounter } from './roomCounter';

export type RoomStatus = 'open' | 'full' | 'migrating' | 'closed';

export type RoomInfo = {
  roomId: string;
  hostPeerId: string;
  hostDisplayName?: string;
  name: string;
  gameId: string;
  gameVersion: number;
  rulesetId: string;
  rulesetName?: string;
  rulesetHash: string;
  contentHash: string;
  mapBundleId: string;
  playerCount: number;
  maxPlayers: number;
  transport: 'webrtc';
  status: RoomStatus;
  epoch?: RoomCounter;
  fencingToken?: RoomCounter;
  freezeTick?: number;
  migratingSince?: number;
  departedHostPeerId?: string;
  createdAt: number;
  lastHeartbeat: number;
};

type RoomSetupIdentity = Pick<RoomInfo, 'gameId' | 'gameVersion' | 'contentHash'>;

export function sameRoomSetup(a: RoomSetupIdentity, b: RoomSetupIdentity): boolean {
  return a.gameId === b.gameId && a.gameVersion === b.gameVersion && a.contentHash === b.contentHash;
}

/** Validate JSON room advertisements before displaying them or accepting a welcome. */
export function isRoomInfo(value: unknown): value is RoomInfo {
  if (!value || typeof value !== 'object') return false;
  const room = value as Partial<RoomInfo>;
  return hasRoomGameIdentity(room) && hasValidRoomCounters(room) && hasRoomDetails(room);
}

function hasRoomDetails(room: Partial<RoomInfo>): boolean {
  const text = [room.roomId, room.hostPeerId, room.name, room.rulesetId, room.rulesetHash, room.contentHash, room.mapBundleId];
  return text.every(field => typeof field === 'string') &&
    [room.playerCount, room.maxPlayers].every(Number.isSafeInteger) &&
    [room.createdAt, room.lastHeartbeat].every(Number.isFinite) &&
    room.transport === 'webrtc' && ['open', 'full', 'migrating', 'closed'].includes(room.status ?? '');
}

function hasRoomGameIdentity(room: Partial<RoomInfo>): boolean {
  return typeof room.gameId === 'string' && room.gameId.trim().length > 0 &&
    typeof room.gameVersion === 'number' && Number.isSafeInteger(room.gameVersion) && room.gameVersion > 0;
}

export type PeerTelemetry = {
  highestAckedTick: number;
  meanRttMs: number;
  isMobile: boolean;
  batteryLevelPct: number;
  workerActive: boolean;
};

export type RoomPeerCandidate = PeerTelemetry & {
  peerId: string;
  roomId: string;
  displayName: string;
  state: 'pending' | 'accepted';
  joinedAt: number;
  updatedAt: number;
};

export type SignalKind = 'offer' | 'answer' | 'ice';

export type RoomSignal = {
  signalId: string;
  roomId: string;
  fromPeerId: string;
  toPeerId: string;
  kind: SignalKind;
  payload: unknown;
  fencingToken?: RoomCounter;
  createdAt: number;
};

export type RoomChatMessage = {
  messageId: string;
  roomId: string;
  fromPeerId: string;
  displayName: string;
  text: string;
  sentAtMs: number;
};

export type RoomDirectory = {
  advertiseRoom(room: RoomInfo): void | Promise<void>;
  heartbeatRoom?(roomId: string, playerCount: number, status: RoomStatus, fencingToken: RoomCounter, currentTick: number): void | Promise<void>;
  closeRoom(roomId: string, fencingToken?: RoomCounter): void | Promise<void>;
  listRooms(): RoomInfo[];
  refreshRooms?(): void | Promise<void>;
  subscribeRooms(listener: (rooms: RoomInfo[]) => void): () => void;
  subscribeRoomPeers?(roomId: string, listener: (peers: RoomPeerCandidate[]) => void): () => void;
  requestJoinRoom?(roomId: string, peerId: string, displayName: string): void | Promise<void>;
  reportPeerTelemetry?(roomId: string, peerId: string, telemetry: PeerTelemetry): void | Promise<void>;
  initiateHostMigration?(roomId: string, finalTick: number, fencingToken?: RoomCounter, intent?: 'leave'): void | Promise<void>;
  claimHostAuthority?(roomId: string, newHostPeerId: string, expectedEpoch: RoomCounter): void | Promise<void>;
  leaveRoom?(roomId: string, peerId: string): void | Promise<void>;
  sendChat?(roomId: string, peerId: string, displayName: string, text: string): void | Promise<void>;
  subscribeChat?(roomId: string, listener: (message: RoomChatMessage) => void): () => void;
  sendSignal(signal: RoomSignal): void | Promise<void>;
  subscribeSignals(peerId: string, listener: (signal: RoomSignal) => void): () => void;
  destroy(): void;
};
