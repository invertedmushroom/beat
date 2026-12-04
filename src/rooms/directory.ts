import type { RoomCounter } from './roomCounter';

export type RoomStatus = 'open' | 'full' | 'migrating' | 'closed';

export type RoomInfo = {
  roomId: string;
  hostPeerId: string;
  name: string;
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
  sendSignal(signal: RoomSignal): void | Promise<void>;
  subscribeSignals(peerId: string, listener: (signal: RoomSignal) => void): () => void;
  destroy(): void;
};
