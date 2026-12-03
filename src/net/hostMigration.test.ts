import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import type { EngineSnapshot } from '../engine/protocol';
import type { RoomDirectory, RoomInfo, RoomPeerCandidate } from '../rooms/directory';
import { ELECTION_BACKOFF_SLOT_MS, HostMigrationCoordinator, rankSuccessorCandidates } from './hostMigration';
import { SnapshotDecoder, SnapshotEncoder } from './snapshotCodec';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeCandidate(overrides: Partial<RoomPeerCandidate>): RoomPeerCandidate {
  return {
    peerId: 'peer-a',
    roomId: 'room-1',
    displayName: 'Peer',
    state: 'accepted',
    highestAckedTick: 100,
    meanRttMs: 30,
    isMobile: false,
    batteryLevelPct: 100,
    workerActive: true,
    joinedAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<RoomInfo> = {}): RoomInfo {
  return {
    roomId: 'room-1',
    hostPeerId: 'host-1',
    name: 'Arena',
    rulesetId: 'default',
    rulesetHash: 'rh',
    contentHash: 'ch',
    mapBundleId: 'map',
    playerCount: 3,
    maxPlayers: 4,
    transport: 'webrtc',
    status: 'open',
    epoch: 1,
    fencingToken: 1,
    freezeTick: 0,
    createdAt: 100,
    lastHeartbeat: 1_000,
    ...overrides,
  };
}

function makeSnapshot(tick: number): EngineSnapshot {
  const rules = createDefaultRuleset();
  return {
    tick,
    nowMs: tick * 33,
    rulesetId: rules.id,
    match: { elapsedTicks: tick, remainingTicks: 1000 - tick, durationTicks: 1000, scoreLimit: 3, finished: false, teams: [] },
    players: [],
    objectives: [],
    projectiles: [],
    physicsBodies: [],
    constraints: [],
    effects: [],
    combatTexts: [],
    mechanicTraces: [],
    aiTraces: [],
  };
}

describe('deterministic host election & HostMigrationCoordinator', () => {
  it('ranks candidates deterministically by freshness, desktop/battery, RTT, join order, and peerId', () => {
    const candidates = [
      makeCandidate({ peerId: 'pending-fresh', state: 'pending', highestAckedTick: 999 }),
      makeCandidate({ peerId: 'dead-worker', workerActive: false, highestAckedTick: 999 }),
      makeCandidate({ peerId: 'mobile-high-tick', isMobile: true, highestAckedTick: 200, batteryLevelPct: 40, meanRttMs: 10 }),
      makeCandidate({ peerId: 'desktop-high-tick', isMobile: false, highestAckedTick: 200, batteryLevelPct: 80, meanRttMs: 40 }),
      makeCandidate({ peerId: 'desktop-low-rtt', isMobile: false, highestAckedTick: 200, batteryLevelPct: 80, meanRttMs: 15 }),
      makeCandidate({ peerId: 'desktop-stale', isMobile: false, highestAckedTick: 195, meanRttMs: 5 }),
    ];

    const ranked = rankSuccessorCandidates(candidates);
    expect(ranked.map((c) => c.peerId)).toEqual([
      'desktop-low-rtt',
      'desktop-high-tick',
      'mobile-high-tick',
      'desktop-stale',
    ]);
  });

  it('claims immediately for rank-0, backs off for rank-1, and cancels fallback when rank-0 wins', async () => {
    vi.useFakeTimers();
    const claimHostAuthority = vi.fn().mockResolvedValue(undefined);
    const onPromotedToHost = vi.fn();
    const onFollowNewHost = vi.fn();
    const onFreeze = vi.fn();
    const onFencingToken = vi.fn();

    const directory: RoomDirectory = {
      advertiseRoom: () => {},
      closeRoom: () => {},
      listRooms: () => [],
      subscribeRooms: () => () => {},
      sendSignal: () => {},
      subscribeSignals: () => () => {},
      claimHostAuthority,
      destroy: () => {},
    };

    const peers = [
      makeCandidate({ peerId: 'peer-rank-0', highestAckedTick: 150, meanRttMs: 20 }),
      makeCandidate({ peerId: 'peer-rank-1', highestAckedTick: 140, meanRttMs: 25 }),
    ];

    const rank0 = new HostMigrationCoordinator({
      directory,
      roomId: 'room-1',
      localPeerId: 'peer-rank-0',
      isHost: false,
      callbacks: {
        getCurrentTick: () => 150,
        getTelemetry: () => ({ highestAckedTick: 150, meanRttMs: 20, isMobile: false, batteryLevelPct: 100, workerActive: true }),
        onPromotedToHost,
        onFreeze,
        onFencingToken,
      },
    });
    const rank1 = new HostMigrationCoordinator({
      directory,
      roomId: 'room-1',
      localPeerId: 'peer-rank-1',
      isHost: false,
      callbacks: {
        getCurrentTick: () => 140,
        getTelemetry: () => ({ highestAckedTick: 140, meanRttMs: 25, isMobile: false, batteryLevelPct: 100, workerActive: true }),
        onFollowNewHost,
      },
    });

    try {
      const migrating = makeRoom({ status: 'migrating', epoch: 2, fencingToken: 2, freezeTick: 150 });
      rank0.onRoomUpdated(migrating, peers);
      rank1.onRoomUpdated(migrating, peers);

      expect(onFreeze).toHaveBeenCalledWith(150);
      expect(onFencingToken).toHaveBeenCalledWith(2);
      // Rank-0 claims immediately; rank-1 has NOT claimed yet.
      expect(claimHostAuthority).toHaveBeenCalledTimes(1);
      expect(claimHostAuthority).toHaveBeenCalledWith('room-1', 'peer-rank-0', 2);

      // Rank-0 wins before rank-1's 1.5s backoff elapses.
      const promoted = makeRoom({ status: 'open', hostPeerId: 'peer-rank-0', epoch: 3, fencingToken: 3 });
      rank0.onRoomUpdated(promoted, peers);
      rank1.onRoomUpdated(promoted, peers);

      expect(onPromotedToHost).toHaveBeenCalledWith(promoted);
      expect(onFollowNewHost).toHaveBeenCalledWith(promoted);

      await vi.advanceTimersByTimeAsync(ELECTION_BACKOFF_SLOT_MS * 2);
      // Rank-1's fallback timer was cancelled when migration resolved.
      expect(claimHostAuthority).toHaveBeenCalledTimes(1);
    } finally {
      rank0.dispose();
      rank1.dispose();
    }
  });

  it('triggers fallback claim for rank-1 after 1.5s if rank-0 fails, and demotes zombie former hosts', async () => {
    vi.useFakeTimers();
    const claimHostAuthority = vi.fn().mockResolvedValue(undefined);
    const initiateHostMigration = vi.fn().mockResolvedValue(undefined);
    const onDemoted = vi.fn();
    const onFollowNewHost = vi.fn();

    const directory: RoomDirectory = {
      advertiseRoom: () => {},
      closeRoom: () => {},
      listRooms: () => [],
      subscribeRooms: () => () => {},
      sendSignal: () => {},
      subscribeSignals: () => () => {},
      claimHostAuthority,
      initiateHostMigration,
      destroy: () => {},
    };

    const peers = [
      makeCandidate({ peerId: 'peer-rank-0', highestAckedTick: 150 }),
      makeCandidate({ peerId: 'peer-rank-1', highestAckedTick: 140 }),
    ];

    const rank1 = new HostMigrationCoordinator({
      directory,
      roomId: 'room-1',
      localPeerId: 'peer-rank-1',
      isHost: false,
      callbacks: {
        getCurrentTick: () => 140,
        getTelemetry: () => ({ highestAckedTick: 140, meanRttMs: 25, isMobile: false, batteryLevelPct: 100, workerActive: true }),
      },
    });
    const oldHost = new HostMigrationCoordinator({
      directory,
      roomId: 'room-1',
      localPeerId: 'host-1',
      isHost: true,
      callbacks: {
        getCurrentTick: () => 155,
        getTelemetry: () => ({ highestAckedTick: 155, meanRttMs: 0, isMobile: false, batteryLevelPct: 100, workerActive: true }),
        onDemoted,
        onFollowNewHost,
      },
    });

    try {
      await oldHost.triggerVoluntaryHandoff('tab_hidden');
      expect(initiateHostMigration).toHaveBeenCalledWith('room-1', 155, 1);

      const migrating = makeRoom({ status: 'migrating', epoch: 2, fencingToken: 2 });
      oldHost.onRoomUpdated(migrating, peers);
      expect(onDemoted).toHaveBeenCalledWith(migrating);
      rank1.onRoomUpdated(migrating, peers);
      expect(claimHostAuthority).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(ELECTION_BACKOFF_SLOT_MS);
      expect(claimHostAuthority).toHaveBeenCalledWith('room-1', 'peer-rank-1', 2);

      const successor = makeRoom({ status: 'open', hostPeerId: 'peer-rank-1', epoch: 3, fencingToken: 3 });
      oldHost.onRoomUpdated(successor);
      expect(onDemoted).toHaveBeenCalledTimes(1);
      expect(onFollowNewHost).toHaveBeenCalledWith(successor);
    } finally {
      rank1.dispose();
      oldHost.dispose();
    }
  });

  it('elects once when the migrating room subscription arrives before eligible peer data', () => {
    const migrating = makeRoom({ status: 'migrating', epoch: 2, fencingToken: 2 });
    const candidate = makeCandidate({ peerId: 'peer-a' });
    let updatePeers!: (peers: RoomPeerCandidate[]) => void;
    const claimHostAuthority = vi.fn().mockResolvedValue(undefined);
    const directory: RoomDirectory = {
      advertiseRoom: () => {}, closeRoom: () => {}, listRooms: () => [migrating],
      subscribeRooms: (listener) => { listener([migrating]); return () => {}; },
      subscribeRoomPeers: (_id, listener) => { updatePeers = listener; return () => {}; },
      sendSignal: () => {}, subscribeSignals: () => () => {}, destroy: () => {}, claimHostAuthority,
    };
    const coordinator = new HostMigrationCoordinator({
      directory, roomId: migrating.roomId, localPeerId: candidate.peerId, isHost: false,
      callbacks: { getCurrentTick: () => 100, getTelemetry: () => candidate },
    });
    try {
      coordinator.start();
      expect(claimHostAuthority).not.toHaveBeenCalled();
      updatePeers([candidate]);
      updatePeers([candidate]);
      expect(claimHostAuthority).toHaveBeenCalledExactlyOnceWith(migrating.roomId, candidate.peerId, 2);
    } finally { coordinator.dispose(); }
  });

  it('drops zombie-host binary snapshots with stale fencing tokens and cleanly resets baselines on new epochs', () => {
    const rules = createDefaultRuleset();
    const oldHostEncoder = new SnapshotEncoder(rules.arena, 60, 3, 1);
    const newHostEncoder = new SnapshotEncoder(rules.arena, 60, 3, 2);
    const decoder = new SnapshotDecoder(rules.arena, 1);

    // Old host delivers ticks 100..102 under fencing token 1.
    const p102 = oldHostEncoder.encode(makeSnapshot(102));
    expect(decoder.receive(p102[0].buffer as ArrayBuffer).snapshot?.tick).toBe(102);

    // New host promoted with fencing token 2 resumes at tick 101 (even lower than 102) -> accepted & watermark advances to 2n!
    const newKey101 = newHostEncoder.encode(makeSnapshot(101));
    const decodedNew = decoder.receive(newKey101[0].buffer as ArrayBuffer);
    expect(decodedNew.snapshot?.tick).toBe(101);
    expect(decoder.fencingTokenWatermark()).toBe(2n);

    // Zombie old host continues sending tick 103 with stale fencing token 1 -> dropped immediately!
    const zombie103 = oldHostEncoder.encode(makeSnapshot(103));
    expect(decoder.receive(zombie103[0].buffer as ArrayBuffer)).toEqual({});
  });

  it('carries full 64-bit fencing tokens past 255 across fragmented packets while keeping token-0 24-byte headers', () => {
    const rules = createDefaultRuleset();
    const legacyReplayEncoder = new SnapshotEncoder(rules.arena, 60, 3, 0);
    const replayPkts = legacyReplayEncoder.encode(makeSnapshot(1));
    expect(replayPkts[0][3]).toBe(0); // Unfenced / replay packets retain exact 24-byte header (flags === 0).

    const enc255 = new SnapshotEncoder(rules.arena, 60, 3, 255);
    const enc256 = new SnapshotEncoder(rules.arena, 60, 3, 256);
    const encHigh64 = new SnapshotEncoder(rules.arena, 60, 3, 0x1_0000_0001n);
    const decoder = new SnapshotDecoder(rules.arena, 255);

    const p255 = enc255.encode(makeSnapshot(10));
    expect(decoder.receive(p255[0].buffer as ArrayBuffer).snapshot?.tick).toBe(10);

    // Token 256 > 255 must be distinct from 255 (no 8-bit clamping!).
    const p256 = enc256.encode(makeSnapshot(11));
    expect(decoder.receive(p256[0].buffer as ArrayBuffer).snapshot?.tick).toBe(11);
    expect(decoder.fencingTokenWatermark()).toBe(256n);
    // Token 255 is now rejected as stale.
    const stale255 = enc255.encode(makeSnapshot(12));
    expect(decoder.receive(stale255[0].buffer as ArrayBuffer)).toEqual({});

    // Multi-packet fragmented frame with 64-bit token > 2^32 must reassemble and reject 0x1_0000_0000n.
    const busy = makeSnapshot(20);
    busy.projectiles = Array.from({ length: 120 }, (_, i) => ({
      projectileId: `proj_${i}`,
      ownerId: 'p0',
      abilityId: 'shot',
      x: i / 50,
      y: 0,
      radius: 0.2,
      color: '#ff0000',
    }));
    const fragPackets = encHigh64.encode(busy);
    expect(fragPackets.length).toBeGreaterThan(1);
    expect(fragPackets.every((p) => p.byteLength <= 1_000 && p[3] === 1)).toBe(true);
    let decodedBusy: EngineSnapshot | undefined;
    for (const pkt of fragPackets.slice().reverse()) {
      decodedBusy = decoder.receive(pkt.buffer as ArrayBuffer).snapshot ?? decodedBusy;
    }
    expect(decodedBusy?.tick).toBe(20);
    expect(decodedBusy?.projectiles).toHaveLength(120);
    expect(decoder.fencingTokenWatermark()).toBe(0x1_0000_0001n);

    const encLower64 = new SnapshotEncoder(rules.arena, 60, 3, 0x1_0000_0000n);
    const stale64 = encLower64.encode(makeSnapshot(21));
    expect(decoder.receive(stale64[0].buffer as ArrayBuffer)).toEqual({});
  });
});
