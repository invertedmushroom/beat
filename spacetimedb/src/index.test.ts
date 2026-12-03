import { describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ scheduled: [] as Array<() => (ctx: unknown) => void>, connected: [] as Array<(ctx: unknown) => void> }));
vi.mock('spacetimedb/server', () => {
  const column = new Proxy({}, { get: () => () => column });
  return {
    t: new Proxy({}, { get: () => () => column }),
    table: (options: { scheduled?: () => (ctx: unknown) => void }, fields: unknown) => {
      if (options.scheduled) sdk.scheduled.push(options.scheduled);
      return { rowType: fields };
    },
    SenderError: Error,
    schema: () => ({
      schemaType: {},
      init: (callback: (ctx: unknown) => void) => callback,
      clientConnected: (callback: (ctx: unknown) => void) => { sdk.connected.push(callback); return callback; },
      reducer: (...args: unknown[]) => {
        const callback = args[args.length - 1] as (ctx: unknown) => void;
        return callback;
      },
    }),
  };
});
import * as directory from './index';

const timestamp = (ms: number) => ({ toMillis: () => BigInt(ms) });
const identity = (id: string) => ({
  id,
  isEqual(other: { id: string }) {
    return other.id === id;
  },
});

type Row = { roomId: string; [key: string]: unknown };

function context(senderId = 'host-id', nowMs = 20_000) {
  const rooms = new Map<string, Row>([
    ['stale', { roomId: 'stale', hostIdentity: identity('stale-host'), hostPeerId: 'stale-host-peer', status: 'open', epoch: 1n, fencingToken: 1n, freezeTick: 0, migratingSince: timestamp(1), lastHeartbeat: timestamp(1), playerCount: 1, maxPlayers: 4 }],
    ['live', { roomId: 'live', hostIdentity: identity('host-id'), hostPeerId: 'host-peer', status: 'open', epoch: 1n, fencingToken: 1n, freezeTick: 0, migratingSince: timestamp(20_000), lastHeartbeat: timestamp(20_000), playerCount: 2, maxPlayers: 4 }],
  ]);
  const peers = new Map<string, Row>([
    ['stale-peer', { membershipId: 'stale-peer', roomId: 'stale', peerIdentity: identity('stale-p'), peerId: 'stale-p', state: 'accepted', updatedAt: timestamp(1) }],
    ['live:peer-1', { membershipId: 'live:peer-1', roomId: 'live', peerIdentity: identity('peer-1-id'), peerId: 'peer-1', state: 'accepted', highestAckedTick: 50, meanRttMs: 25, isMobile: false, batteryLevelPct: 100, workerActive: true, joinedAt: timestamp(10_000), updatedAt: timestamp(19_500) }],
    ['orphan', { membershipId: 'orphan', roomId: 'missing', peerIdentity: identity('orphan-p'), peerId: 'orphan-p', state: 'accepted', updatedAt: timestamp(1) }],
    ['old-request', { membershipId: 'old-request', roomId: 'live', peerIdentity: identity('old-p'), peerId: 'old-p', state: 'pending', updatedAt: timestamp(-100_000) }],
    ['recent-request', { membershipId: 'recent-request', roomId: 'live', peerIdentity: identity('recent-p'), peerId: 'recent-p', state: 'pending', updatedAt: timestamp(19_000) }],
  ]);
  const signals = new Map<string, Row>([
    ['expired', { signalId: 'expired', roomId: 'live', fromPeerId: 'host-peer', toPeerId: 'peer-1', createdAt: timestamp(-200_000) }],
    ['live-signal', { signalId: 'live-signal', roomId: 'live', fromPeerId: 'host-peer', toPeerId: 'peer-1', createdAt: timestamp(20_000) }],
  ]);
  function table(rows: Map<string, Row>, primary: string) {
    const deleteByField = (field: string) => (val: string) => {
      for (const [id, row] of rows) if (row[field] === val) rows.delete(id);
    };
    return {
      iter: () => [...rows.values()],
      insert: (row: Row) => { rows.set(String(row[primary]), row); },
      [primary]: {
        find: (id: string) => rows.get(id),
        delete: (id: string) => rows.delete(id),
        update: (row: Row) => { rows.set(String(row[primary]), row); },
      },
      roomId: primary === 'roomId'
        ? { find: (id: string) => rows.get(id), delete: (id: string) => rows.delete(id), update: (row: Row) => { rows.set(String(row.roomId), row); } }
        : { delete: deleteByField('roomId') },
      toPeerId: { delete: deleteByField('toPeerId') },
      fromPeerId: { delete: deleteByField('fromPeerId') },
    };
  }
  const sweepRows: unknown[] = [];
  const ctx = {
    sender: identity(senderId),
    timestamp: timestamp(nowMs),
    db: {
      hostedRoom: table(rooms, 'roomId'),
      hostedRoomPeer: table(peers, 'membershipId'),
      hostedRoomSignal: table(signals, 'signalId'),
      hostedRoomSweep: { sweepId: { find: () => sweepRows[0] }, insert: (row: unknown) => sweepRows.push(row) },
    },
  };
  return { ctx, rooms, peers, signals, sweepRows };
}

describe('autonomous directory expiry and split-brain-safe host migration', () => {
  it('registers an interval sweep that cleans stale and orphan rows without a browser pruning call', () => {
    const state = context();
    expect(sdk.scheduled).toHaveLength(1);
    sdk.scheduled[0]()(state.ctx);
    expect([...state.rooms.keys()]).toEqual(['live']);
    expect([...state.peers.keys()]).toEqual(['live:peer-1', 'recent-request']);
    expect([...state.signals.keys()]).toEqual(['live-signal']);
  });

  it('seeds the sweep once on init and on connection for an existing database upgrade', () => {
    const state = context();
    expect(sdk.connected).toHaveLength(1);
    sdk.connected[0](state.ctx);
    sdk.connected[0](state.ctx);
    (directory.init as unknown as (ctx: unknown) => void)(state.ctx);
    expect(state.sweepRows).toHaveLength(1);
  });

  it('rejects a stale room join before the next sweep executes', () => {
    const state = context();
    const join = directory.requestJoinHostedRoom as unknown as (ctx: unknown, args: { roomId: string; peerId: string; displayName: string }) => void;
    expect(() => join(state.ctx, { roomId: 'stale', peerId: 'joining', displayName: 'Player' })).toThrow('expired');
  });

  it('transitions an expired room with surviving peers into migrating instead of deleting it, then sweeps after grace expiry', () => {
    const state = context('host-id', 30_000);
    // Live room host heartbeat is at 20_000 (10s stale > 8s TTL), while peer-1 updated at 19_500 (10.5s <= 12s peer TTL).
    sdk.scheduled[0]()(state.ctx);
    const live = state.rooms.get('live')!;
    expect(live.status).toBe('migrating');
    expect(live.epoch).toBe(2n);
    expect(live.fencingToken).toBe(2n);
    expect(state.peers.has('live:peer-1')).toBe(true);

    // Advance past 12s migration grace window -> unclaimed migrating room is swept cleanly.
    state.ctx.timestamp = timestamp(45_000);
    sdk.scheduled[0]()(state.ctx);
    expect(state.rooms.has('live')).toBe(false);
  });

  it('enforces atomic epoch compare-and-swap on claimHostAuthority and rejects zombie host heartbeats', () => {
    const state = context('host-id', 20_000);
    const initiate = directory.initiateHostMigration as unknown as (ctx: unknown, args: { roomId: string; finalTick: number }) => void;
    const claim = directory.claimHostAuthority as unknown as (ctx: unknown, args: { roomId: string; newHostPeerId: string; expectedEpoch: bigint }) => void;
    const heartbeat = directory.heartbeatHostedRoom as unknown as (ctx: unknown, args: { roomId: string; playerCount: number; status: string; fencingToken: bigint; currentTick: number }) => void;
    const signal = directory.sendHostedRoomSignal as unknown as (ctx: unknown, args: { signalId: string; roomId: string; fromPeerId: string; toPeerId: string; signalKind: string; payloadJson: string }) => void;

    // 1. Voluntary handoff bumps epoch 1 -> 2, fencingToken 1 -> 2, freezes at tick 144.
    initiate(state.ctx, { roomId: 'live', finalTick: 144 });
    expect(state.rooms.get('live')!.status).toBe('migrating');
    expect(state.rooms.get('live')!.epoch).toBe(2n);
    expect(state.rooms.get('live')!.fencingToken).toBe(2n);
    expect(state.rooms.get('live')!.freezeTick).toBe(144);

    // 2. Signaling remains open during migration for WebRTC re-meshing.
    state.ctx.sender = identity('peer-1-id');
    signal(state.ctx, { signalId: 'sig-mig', roomId: 'live', fromPeerId: 'peer-1', toPeerId: 'host-peer', signalKind: 'ice', payloadJson: '{}' });
    expect(state.signals.has('sig-mig')).toBe(true);

    // 3. Stale epoch claim is rejected.
    expect(() => claim(state.ctx, { roomId: 'live', newHostPeerId: 'peer-1', expectedEpoch: 1n })).toThrow(/Epoch mismatch/);

    // 4. Valid claim promotes peer-1, advances epoch 2 -> 3, fencingToken 2 -> 3, removes promoted peer row.
    claim(state.ctx, { roomId: 'live', newHostPeerId: 'peer-1', expectedEpoch: 2n });
    const promoted = state.rooms.get('live')!;
    expect(promoted.status).toBe('open');
    expect(promoted.hostPeerId).toBe('peer-1');
    expect(promoted.epoch).toBe(3n);
    expect(promoted.fencingToken).toBe(3n);
    expect(state.peers.has('live:peer-1')).toBe(false);

    // 5. Zombie former host attempting heartbeat with old token or identity is rejected.
    state.ctx.sender = identity('host-id');
    expect(() => heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 1n, currentTick: 145 })).toThrow();

    // 6. New host sending wrong fencingToken is also rejected; matching fencingToken 3n succeeds.
    state.ctx.sender = identity('peer-1-id');
    expect(() => heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 2n, currentTick: 145 })).toThrow(/fencing token/);
    heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 3n, currentTick: 150 });
    expect(state.rooms.get('live')!.freezeTick).toBe(150);
  });
});
