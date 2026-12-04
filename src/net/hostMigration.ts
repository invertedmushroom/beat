import type { PeerTelemetry, RoomDirectory, RoomInfo, RoomPeerCandidate } from '../rooms/directory';

import { readRoomCounter, wireRoomCounter, type RoomCounter } from '../rooms/roomCounter';

export const ELECTION_BACKOFF_SLOT_MS = 1_500;
export const TELEMETRY_INTERVAL_MS = 2_000;
const SUCCESSOR_TELEMETRY_TTL_MS = 12_000;

function isActiveSuccessor(peer: RoomPeerCandidate, now: number): boolean {
  return peer.state === 'accepted' && peer.workerActive && now - peer.updatedAt <= SUCCESSOR_TELEMETRY_TTL_MS;
}

/**
 * Deterministic total-order successor election:
 * 1. Accepted peers with recent active-worker telemetry
 * 2. Highest acknowledged simulation tick (freshest baseline)
 * 3. Desktop before mobile (avoid background-throttled phones)
 * 4. Higher battery level
 * 5. Lowest mean RTT
 * 6. Earliest join timestamp, then lexicographical peerId tie-breaker
 */
export function rankSuccessorCandidates(peers: readonly RoomPeerCandidate[], now = Date.now()): RoomPeerCandidate[] {
  return peers
    .filter((peer) => isActiveSuccessor(peer, now))
    .sort((a, b) => {
      if (b.highestAckedTick !== a.highestAckedTick) return b.highestAckedTick - a.highestAckedTick;
      if (a.isMobile !== b.isMobile) return a.isMobile ? 1 : -1;
      if (b.batteryLevelPct !== a.batteryLevelPct) return b.batteryLevelPct - a.batteryLevelPct;
      if (a.meanRttMs !== b.meanRttMs) return a.meanRttMs - b.meanRttMs;
      if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
      return a.peerId.localeCompare(b.peerId);
    });
}

export type HostMigrationCallbacks = {
  getCurrentTick: () => number;
  getTelemetry: () => PeerTelemetry;
  onFencingToken?: (fencingToken: RoomCounter) => void;
  onFreeze?: (freezeTick: number) => void;
  onPromotedToHost?: (room: RoomInfo) => void | Promise<void>;
  onFollowNewHost?: (room: RoomInfo) => void | Promise<void>;
  onDemoted?: (room: RoomInfo) => void | Promise<void>;
  onDepartureExpired?: () => void;
  onLog?: (message: string) => void;
};

export type HostMigrationOptions = {
  directory: RoomDirectory;
  roomId: string;
  localPeerId: string;
  isHost: boolean;
  initialEpoch?: RoomCounter;
  initialFencingToken?: RoomCounter;
  callbacks: HostMigrationCallbacks;
};

/**
 * Coordinates split-brain-safe host migration across RoomDirectory subscriptions,
 * deterministic peer election, monotonic fencing-token propagation, and voluntary
 * mobile background handoff.
 */
export class HostMigrationCoordinator {
  private currentEpoch: bigint;
  private maxObservedFencingToken: bigint;
  private ownedHostFencingToken?: bigint;
  private isHost: boolean;
  private lastHostPeerId?: string;
  private migratingEpoch?: bigint;
  private pendingElection?: RoomInfo;
  private latestPeers: RoomPeerCandidate[] = [];
  private electionTimer?: number;
  private telemetryTimer?: number;
  private unsubscribeRooms?: () => void;
  private unsubscribePeers?: () => void;
  private voluntaryHandoffInFlight = false;
  private departing = false;
  private disposed = false;

  private readonly visibilityListener = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && this.isHost && this.options.callbacks.getTelemetry().isMobile) {
      void this.triggerVoluntaryHandoff('tab_hidden');
    }
  };

  private readonly pagehideListener = () => {
    if (this.isHost) {
      void this.triggerVoluntaryHandoff('pagehide');
    }
  };

  constructor(private readonly options: HostMigrationOptions) {
    this.currentEpoch = readRoomCounter(options.initialEpoch ?? 1);
    this.maxObservedFencingToken = readRoomCounter(options.initialFencingToken ?? 1);
    this.isHost = options.isHost;
    if (options.isHost) {
      this.ownedHostFencingToken = this.maxObservedFencingToken;
    }
  }

  start(): void {
    if (this.disposed) return;
    this.unsubscribeRooms = this.options.directory.subscribeRooms((rooms) => {
      const room = rooms.find((candidate) => candidate.roomId === this.options.roomId);
      if (room) {
        this.onRoomUpdated(room);
      } else if (this.departing && this.migratingEpoch !== undefined) {
        this.options.callbacks.onDepartureExpired?.();
      }
    });
    this.unsubscribePeers = this.options.directory.subscribeRoomPeers?.(this.options.roomId, (peers) => {
      this.latestPeers = peers;
      this.scheduleElectionClaim();
    });
    if (!this.isHost) {
      this.startTelemetryLoop();
    }
    this.bindLifecycleListeners();
  }

  fencingToken(): RoomCounter {
    return wireRoomCounter(this.maxObservedFencingToken);
  }

  epoch(): RoomCounter {
    return wireRoomCounter(this.currentEpoch);
  }

  canPassHosting(): boolean {
    const now = Date.now();
    return this.isHost && !!this.options.directory.initiateHostMigration &&
      this.latestPeers.some(peer => peer.peerId !== this.options.localPeerId && isActiveSuccessor(peer, now));
  }

  /** Directly process a room update (also invoked by directory subscription). */
  onRoomUpdated(room: RoomInfo, peers?: readonly RoomPeerCandidate[]): void {
    if (this.disposed || room.roomId !== this.options.roomId) return;
    if (peers) this.latestPeers = [...peers];

    const nextEpoch = readRoomCounter(room.epoch ?? this.currentEpoch);
    const nextToken = readRoomCounter(room.fencingToken ?? this.maxObservedFencingToken);
    if (nextToken < this.maxObservedFencingToken || nextEpoch < this.currentEpoch) return;

    if (nextToken > this.maxObservedFencingToken) {
      this.maxObservedFencingToken = nextToken;
      this.options.callbacks.onFencingToken?.(wireRoomCounter(nextToken));
    }

    const wasHost = this.isHost;
    const isNowHost = room.hostPeerId === this.options.localPeerId;
    const hostChanged = this.lastHostPeerId !== undefined && this.lastHostPeerId !== room.hostPeerId;
    this.lastHostPeerId = room.hostPeerId;

    // 1. Zombie host demotion guard: if another peer owns the room or authority moved past us, step down immediately.
    if (wasHost && (!isNowHost || room.status === 'migrating')) {
      this.isHost = false;
      this.ownedHostFencingToken = undefined;
      this.clearElectionTimer();
      this.startTelemetryLoop();
      this.options.callbacks.onLog?.(`host authority revoked (epoch ${nextEpoch}, token ${nextToken})`);
      void this.options.callbacks.onDemoted?.(room);
    }

    if (room.status === 'closed') {
      this.dispose();
      return;
    }

    if (room.status === 'migrating') {
      this.currentEpoch = nextEpoch;
      if (this.migratingEpoch === nextEpoch) return;
      this.migratingEpoch = nextEpoch;
      this.clearElectionTimer();
      this.options.callbacks.onFreeze?.(room.freezeTick ?? this.options.callbacks.getCurrentTick());
      this.pendingElection = room;
      this.scheduleElectionClaim();
      return;
    }

    // Room is active ('open' | 'full').
    const wasMigrating = this.migratingEpoch !== undefined;
    this.migratingEpoch = undefined;
    this.pendingElection = undefined;
    if (wasMigrating || hostChanged) this.voluntaryHandoffInFlight = false;
    this.clearElectionTimer();

    if (nextEpoch > this.currentEpoch || wasMigrating || hostChanged) {
      this.currentEpoch = nextEpoch;
      if (isNowHost && !wasHost) {
        this.isHost = true;
        this.ownedHostFencingToken = nextToken;
        this.stopTelemetryLoop();
        this.options.callbacks.onLog?.(`promoted to authoritative host (epoch ${this.currentEpoch}, token ${this.maxObservedFencingToken})`);
        void this.options.callbacks.onPromotedToHost?.(room);
      } else if (!isNowHost && (wasHost || wasMigrating || hostChanged)) {
        this.isHost = false;
        this.ownedHostFencingToken = undefined;
        this.startTelemetryLoop();
        this.options.callbacks.onLog?.(`following new host ${room.hostPeerId} (epoch ${this.currentEpoch}, token ${this.maxObservedFencingToken})`);
        void this.options.callbacks.onFollowNewHost?.(room);
      }
    }
  }

  async triggerVoluntaryHandoff(reason: 'tab_hidden' | 'pagehide' | 'leave'): Promise<boolean> {
    if (this.disposed || !this.isHost || this.voluntaryHandoffInFlight) return false;
    if (!this.options.directory.initiateHostMigration || this.ownedHostFencingToken === undefined) return false;
    this.voluntaryHandoffInFlight = true;
    this.departing = reason === 'leave';
    const finalTick = this.options.callbacks.getCurrentTick();
    this.options.callbacks.onLog?.(`initiating voluntary host handoff (${reason}) at tick ${finalTick}`);
    try {
      const token = wireRoomCounter(this.ownedHostFencingToken);
      if (this.departing) await this.options.directory.initiateHostMigration(this.options.roomId, finalTick, token, 'leave');
      else await this.options.directory.initiateHostMigration(this.options.roomId, finalTick, token);
      return true;
    } catch (error: unknown) {
      this.voluntaryHandoffInFlight = false;
      this.departing = false;
      this.options.callbacks.onLog?.(`voluntary host handoff failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearElectionTimer();
    this.stopTelemetryLoop();
    this.unsubscribeRooms?.();
    this.unsubscribePeers?.();
    this.unsubscribeRooms = undefined;
    this.unsubscribePeers = undefined;
    this.unbindLifecycleListeners();
  }

  private scheduleElectionClaim(): void {
    const room = this.pendingElection;
    if (!room || !this.options.directory.claimHostAuthority || !this.options.callbacks.getTelemetry().workerActive) return;
    const ranked = rankSuccessorCandidates(this.latestPeers);
    const localRank = ranked.findIndex((candidate) => candidate.peerId === this.options.localPeerId);
    if (localRank === -1) return;
    this.pendingElection = undefined;

    const targetEpoch = readRoomCounter(room.epoch ?? this.currentEpoch);
    const attempt = async () => {
      if (this.disposed || this.migratingEpoch !== targetEpoch) return;
      try {
        await this.options.directory.claimHostAuthority?.(this.options.roomId, this.options.localPeerId, wireRoomCounter(targetEpoch));
      } catch (error: unknown) {
        this.options.callbacks.onLog?.(`host claim deferred: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    if (localRank === 0) {
      void attempt();
      return;
    }

    const delayMs = localRank * ELECTION_BACKOFF_SLOT_MS;
    this.electionTimer = globalThis.setTimeout(() => {
      this.electionTimer = undefined;
      void attempt();
    }, delayMs) as unknown as number;
  }

  private startTelemetryLoop(): void {
    if (this.telemetryTimer !== undefined || !this.options.directory.reportPeerTelemetry) return;
    const push = () => {
      if (this.disposed || this.isHost) return;
      const telemetry = this.options.callbacks.getTelemetry();
      void Promise.resolve(
        this.options.directory.reportPeerTelemetry?.(this.options.roomId, this.options.localPeerId, telemetry),
      ).catch(() => {
        // Best-effort telemetry; room may be transitioning or disconnected.
      });
    };
    push();
    this.telemetryTimer = globalThis.setInterval(push, TELEMETRY_INTERVAL_MS) as unknown as number;
  }

  private stopTelemetryLoop(): void {
    if (this.telemetryTimer !== undefined) {
      globalThis.clearInterval(this.telemetryTimer);
      this.telemetryTimer = undefined;
    }
  }

  private clearElectionTimer(): void {
    if (this.electionTimer !== undefined) {
      globalThis.clearTimeout(this.electionTimer);
      this.electionTimer = undefined;
    }
  }

  private bindLifecycleListeners(): void {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.pagehideListener);
    }
  }

  private unbindLifecycleListeners(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.pagehideListener);
    }
  }
}
