import { describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  scheduled: [] as Array<() => (ctx: unknown) => void>,
  connected: [] as Array<(ctx: unknown) => void>,
  rlsFilters: [] as string[],
}));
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
      clientVisibilityFilter: {
        sql: (filter: string) => { sdk.rlsFilters.push(filter); return filter; },
      },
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
  toHexString: () => id,
  isEqual(other: { id: string }) {
    return other.id === id;
  },
});

type Row = { roomId?: string; [key: string]: unknown };

function context(senderId = 'host-id', nowMs = 20_000) {
  const rooms = new Map<string, Row>([
    ['stale', { roomId: 'stale', hostIdentity: identity('stale-host'), hostPeerId: 'stale-host-peer', hostDisplayName: 'StaleHost', status: 'open', epoch: 1n, fencingToken: 1n, freezeTick: 0, migratingSince: timestamp(1), lastHeartbeat: timestamp(1), playerCount: 1, maxPlayers: 4 }],
    ['live', { roomId: 'live', hostIdentity: identity('host-id'), hostPeerId: 'host-peer', hostDisplayName: 'Captain', status: 'open', epoch: 1n, fencingToken: 1n, freezeTick: 0, migratingSince: timestamp(20_000), lastHeartbeat: timestamp(20_000), playerCount: 2, maxPlayers: 4 }],
  ]);
  const peers = new Map<string, Row>([
    ['stale-peer', { membershipId: 'stale-peer', roomId: 'stale', peerIdentity: identity('stale-p'), peerId: 'stale-p', displayName: 'StalePeer', state: 'accepted', updatedAt: timestamp(1) }],
    ['live:peer-1', { membershipId: 'live:peer-1', roomId: 'live', peerIdentity: identity('peer-1-id'), peerId: 'peer-1', displayName: 'Scout', state: 'accepted', highestAckedTick: 50, meanRttMs: 25, isMobile: false, batteryLevelPct: 100, workerActive: true, joinedAt: timestamp(10_000), updatedAt: timestamp(19_500) }],
    ['orphan', { membershipId: 'orphan', roomId: 'missing', peerIdentity: identity('orphan-p'), peerId: 'orphan-p', displayName: 'Orphan', state: 'accepted', updatedAt: timestamp(1) }],
    ['old-request', { membershipId: 'old-request', roomId: 'live', peerIdentity: identity('old-p'), peerId: 'old-p', displayName: 'OldPending', state: 'pending', updatedAt: timestamp(-100_000) }],
    ['recent-request', { membershipId: 'recent-request', roomId: 'live', peerIdentity: identity('recent-p'), peerId: 'recent-p', displayName: 'RecentPending', state: 'pending', updatedAt: timestamp(19_000) }],
  ]);
  const signals = new Map<string, Row>([
    ['expired', { signalId: 'expired', roomId: 'live', fromPeerId: 'host-peer', toPeerId: 'peer-1', createdAt: timestamp(-200_000) }],
    ['live-signal', { signalId: 'live-signal', roomId: 'live', fromPeerId: 'host-peer', toPeerId: 'peer-1', createdAt: timestamp(20_000) }],
  ]);
  const chatEvents: Row[] = [];
  const rateLimits = new Map<string, Row>([
    ['stale-chatter', { senderKey: 'stale-chatter', tokensMilli: 2_000, updatedAtMs: BigInt(-200_000), mutedUntilMs: 0n }],
    ['muted-chatter', { senderKey: 'muted-chatter', tokensMilli: 0, updatedAtMs: BigInt(-200_000), mutedUntilMs: BigInt(90_000) }],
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
        : { delete: deleteByField('roomId'), filter: (id: string) => [...rows.values()].filter((row) => row.roomId === id) },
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
      hostedRoomChat: { insert: (row: Row) => { chatEvents.push(row); } },
      chatRateLimit: table(rateLimits, 'senderKey'),
      hostedRoomSweep: { sweepId: { find: () => sweepRows[0] }, insert: (row: unknown) => sweepRows.push(row) },
    },
  };
  return { ctx, rooms, peers, signals, chatEvents, rateLimits, sweepRows };
}

describe('advertising a game setup', () => {
  const room = {
    roomId: 'new-room', hostPeerId: 'host-peer', hostDisplayName: 'Captain', name: 'Ferry', gameId: 'platformer', gameVersion: 2,
    rulesetId: 'platformer', rulesetHash: 'rules', contentHash: 'content', mapBundleId: 'platformer',
    playerCount: 1, maxPlayers: 2, transport: 'webrtc', status: 'open', fencingToken: 1n,
  };
  const create = directory.createHostedRoom as unknown as (ctx: unknown, args: typeof room) => void;

  it('stores the game ID and version supplied by the host', () => {
    const state = context();
    create(state.ctx, room);
    expect(state.rooms.get(room.roomId)).toMatchObject({ gameId: 'platformer', gameVersion: 2 });
  });

  it.each([
    { overrides: { gameId: 'bad/id' }, reason: 'gameId' },
    { overrides: { gameVersion: 0 }, reason: 'gameVersion' },
    { overrides: { name: 'Bad Fuck Room' }, reason: 'disallowed' },
    { overrides: { hostDisplayName: 'sh1thead' }, reason: 'disallowed' },
  ])('rejects $overrides before inserting a room', ({ overrides, reason }) => {
    const state = context();
    expect(() => create(state.ctx, { ...room, ...overrides })).toThrow(reason);
    expect(state.rooms.has(room.roomId)).toBe(false);
  });
});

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
    state.signals.set('other-room', { signalId: 'other-room', roomId: 'stale', toPeerId: 'host-peer', fromPeerId: 'other-peer' });
    const initiate = directory.initiateHostMigration as unknown as (ctx: unknown, args: { roomId: string; finalTick: number; fencingToken: bigint }) => void;
    const claim = directory.claimHostAuthority as unknown as (ctx: unknown, args: { roomId: string; newHostPeerId: string; expectedEpoch: bigint }) => void;
    const heartbeat = directory.heartbeatHostedRoom as unknown as (ctx: unknown, args: { roomId: string; playerCount: number; status: string; fencingToken: bigint; currentTick: number }) => void;
    const signal = directory.sendHostedRoomSignal as unknown as (ctx: unknown, args: { signalId: string; roomId: string; fromPeerId: string; toPeerId: string; signalKind: string; payloadJson: string }) => void;

    // 1. Voluntary handoff bumps epoch 1 -> 2, fencingToken 1 -> 2, freezes at tick 144.
    initiate(state.ctx, { roomId: 'live', finalTick: 144, fencingToken: 1n });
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
    expect(state.signals.has('sig-mig')).toBe(false);
    expect(state.signals.has('other-room')).toBe(true);

    // 5. Zombie former host attempting heartbeat with old token or identity is rejected.
    state.ctx.sender = identity('host-id');
    expect(() => heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 1n, currentTick: 145 })).toThrow();

    // 6. New host sending wrong fencingToken is also rejected; matching fencingToken 3n succeeds.
    state.ctx.sender = identity('peer-1-id');
    expect(() => heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 2n, currentTick: 145 })).toThrow(/fencing token/);
    heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 3n, currentTick: 150 });
    expect(state.rooms.get('live')!.freezeTick).toBe(150);
  });

  it('keeps the host active when no eligible successor has a recent checkpoint', () => {
    const state = context();
    state.peers.get('live:peer-1')!.workerActive = false;
    const initiate = directory.initiateHostMigration as unknown as (ctx: unknown, args: { roomId: string; finalTick: number; fencingToken: bigint }) => void;
    expect(() => initiate(state.ctx, { roomId: 'live', finalTick: 30, fencingToken: 1n })).toThrow();
    expect(state.rooms.get('live')!.status).toBe('open');
  });

  it('only releases the departing host seat when a successor claims the room', () => {
    const state = context();
    const leave = directory.passHostingAndLeave as unknown as (ctx: unknown, args: { roomId: string; finalTick: number; fencingToken: bigint }) => void;
    const claim = directory.claimHostAuthority as unknown as (ctx: unknown, args: { roomId: string; newHostPeerId: string; expectedEpoch: bigint }) => void;
    const request = { roomId: 'live', finalTick: 88, fencingToken: 1n };
    const peer = state.peers.get('live:peer-1')!;
    peer.workerActive = false;
    expect(() => leave(state.ctx, request)).toThrow(/successor/);
    expect(state.rooms.get('live')).toMatchObject({ status: 'open', playerCount: 2, fencingToken: 1n });
    peer.workerActive = true;
    expect(() => leave(state.ctx, { ...request, fencingToken: 0n })).toThrow();
    leave(state.ctx, request);
    expect(state.rooms.get('live')).toMatchObject({ status: 'migrating', playerCount: 2, departedHostPeerId: 'host-peer' });
    expect(() => leave(state.ctx, request)).toThrow();
    state.ctx.sender = identity('peer-1-id');
    claim(state.ctx, { roomId: 'live', newHostPeerId: 'peer-1', expectedEpoch: 2n });
    expect(state.rooms.get('live')).toMatchObject({ status: 'open', playerCount: 1, departedHostPeerId: 'host-peer' });
    expect(state.peers.has('live:host-peer')).toBe(false);
  });

  it('blocks a same-browser former host tab sharing the same STDB identity from closing or mutating the successor room', () => {
    // Both Tab A (old host) and Tab B (successor) share the exact same SpacetimeDB Identity ('shared-browser-id').
    const state = context('shared-browser-id', 20_000);
    const live = state.rooms.get('live')!;
    live.hostIdentity = identity('shared-browser-id');
    live.hostPeerId = 'tab-a';
    const peerB = state.peers.get('live:peer-1')!;
    peerB.peerIdentity = identity('shared-browser-id');
    peerB.peerId = 'tab-b';
    peerB.membershipId = 'live:tab-b';
    state.peers.delete('live:peer-1');
    state.peers.set('live:tab-b', peerB);
    // Add a second peer so we can also test acceptJoinHostedRoom and initiateHostMigration after promotion.
    state.peers.set('live:tab-c', {
      membershipId: 'live:tab-c',
      roomId: 'live',
      peerIdentity: identity('other-browser-id'),
      peerId: 'tab-c',
      state: 'accepted',
      workerActive: true,
      updatedAt: timestamp(19_800),
    });

    const initiate = directory.initiateHostMigration as unknown as (ctx: unknown, args: { roomId: string; finalTick: number; fencingToken: bigint }) => void;
    const claim = directory.claimHostAuthority as unknown as (ctx: unknown, args: { roomId: string; newHostPeerId: string; expectedEpoch: bigint }) => void;
    const close = directory.closeHostedRoom as unknown as (ctx: unknown, args: { roomId: string; fencingToken: bigint }) => void;
    const accept = directory.acceptJoinHostedRoom as unknown as (ctx: unknown, args: { roomId: string; peerId: string; fencingToken: bigint }) => void;
    const heartbeat = directory.heartbeatHostedRoom as unknown as (ctx: unknown, args: { roomId: string; playerCount: number; status: string; fencingToken: bigint; currentTick: number }) => void;

    // Tab A hands off with token 1n; Tab B claims authority and receives fencingToken 3n.
    initiate(state.ctx, { roomId: 'live', finalTick: 90, fencingToken: 1n });
    claim(state.ctx, { roomId: 'live', newHostPeerId: 'tab-b', expectedEpoch: 2n });
    expect(state.rooms.get('live')!.hostPeerId).toBe('tab-b');
    expect(state.rooms.get('live')!.fencingToken).toBe(3n);

    // Tab A still has the SAME SpacetimeDB identity ('shared-browser-id'), but holds stale fencingToken 1n.
    // Every host-only mutation with stale token 1n must be rejected while leaving Tab B's room alive.
    expect(() => close(state.ctx, { roomId: 'live', fencingToken: 1n })).toThrow(/fencing token/);
    expect(() => accept(state.ctx, { roomId: 'live', peerId: 'tab-c', fencingToken: 1n })).toThrow(/fencing token/);
    expect(() => initiate(state.ctx, { roomId: 'live', finalTick: 91, fencingToken: 1n })).toThrow(/fencing token/);
    expect(() => heartbeat(state.ctx, { roomId: 'live', playerCount: 2, status: 'open', fencingToken: 1n, currentTick: 91 })).toThrow(/fencing token/);
    expect(state.rooms.has('live')).toBe(true);

    // Tab B's valid token 3n succeeds.
    accept(state.ctx, { roomId: 'live', peerId: 'tab-c', fencingToken: 3n });
    close(state.ctx, { roomId: 'live', fencingToken: 3n });
    expect(state.rooms.has('live')).toBe(false);
  });

  it('admits only returning accepted members when a migrated room is full', () => {
    const state = context('peer-1-id');
    Object.assign(state.rooms.get('live')!, { status: 'full', playerCount: 4 });
    const join = directory.requestJoinHostedRoom as unknown as (ctx: unknown, args: { roomId: string; peerId: string; displayName: string }) => void;
    const args = { roomId: 'live', peerId: 'peer-1', displayName: 'Player' };
    expect(() => join(state.ctx, args)).not.toThrow();
    expect(() => join(state.ctx, { ...args, peerId: 'new' })).toThrow();
    state.ctx.sender = identity('another-identity');
    expect(() => join(state.ctx, args)).toThrow();
  });

  it('reserves the former host seat across a full-room handoff until admission or timeout', () => {
    const state = context();
    Object.assign(state.rooms.get('live')!, { maxPlayers: 2, status: 'full' });
    const initiate = directory.initiateHostMigration as unknown as (ctx: unknown, args: { roomId: string; finalTick: number; fencingToken: bigint }) => void;
    const claim = directory.claimHostAuthority as unknown as (ctx: unknown, args: { roomId: string; newHostPeerId: string; expectedEpoch: bigint }) => void;
    const join = directory.requestJoinHostedRoom as unknown as (ctx: unknown, args: { roomId: string; peerId: string; displayName: string }) => void;
    initiate(state.ctx, { roomId: 'live', finalTick: 100, fencingToken: 1n });
    state.ctx.sender = identity('peer-1-id');
    claim(state.ctx, { roomId: 'live', newHostPeerId: 'peer-1', expectedEpoch: 2n });

    const returning = { roomId: 'live', peerId: 'host-peer', displayName: 'Original' };
    expect(() => join(state.ctx, returning)).toThrow(/another identity/);
    state.ctx.sender = identity('host-id');
    join(state.ctx, returning);
    join(state.ctx, returning);
    expect(state.rooms.get('live')!.playerCount).toBe(2);
    expect(state.peers.get('live:host-peer')).toMatchObject({ state: 'returning', workerActive: false, displayName: 'Original' });
    expect(() => join(state.ctx, { ...returning, peerId: 'unreserved' })).toThrow(/full/);

    state.ctx.timestamp = timestamp(81_000);
    state.rooms.get('live')!.lastHeartbeat = state.ctx.timestamp;
    expect(() => join(state.ctx, returning)).toThrow(/full/);
    sdk.scheduled[0]()(state.ctx);
    expect(state.peers.has('live:host-peer')).toBe(false);
  });
});

describe('hosted room chat and moderation', () => {
  const sendChat = directory.sendHostedRoomChat as unknown as (
    ctx: unknown,
    args: { messageId: string; roomId: string; peerId: string; text: string },
  ) => void;
  const join = directory.requestJoinHostedRoom as unknown as (
    ctx: unknown,
    args: { roomId: string; peerId: string; displayName: string },
  ) => void;

  it('rejects disallowed display names on join and exports row-level security filters for chat and signals', () => {
    const state = context('joiner-id');
    expect(() => join(state.ctx, { roomId: 'live', peerId: 'joiner', displayName: 'sh1thead' })).toThrow(/disallowed/);
    expect(sdk.rlsFilters).toEqual([
      'SELECT c.* FROM hosted_room_chat c JOIN hosted_room r ON c.room_id = r.room_id WHERE r.host_identity = :sender',
      "SELECT c.* FROM hosted_room_chat c JOIN hosted_room_peer p ON c.room_id = p.room_id WHERE p.peer_identity = :sender AND p.state = 'accepted'",
      'SELECT * FROM hosted_room_signal WHERE to_identity = :sender',
    ]);
  });

  it('lets host and accepted peers send masked chat, rejects pending or spoofed senders, and rate-limits bursts', () => {
    const state = context('host-id', 20_000);

    // Host sends chat -> stamped with authoritative hostDisplayName and masked text.
    sendChat(state.ctx, { messageId: 'm1', roomId: 'live', peerId: 'host-peer', text: 'watch out, fuck!' });
    expect(state.chatEvents[0]).toMatchObject({
      messageId: 'm1',
      roomId: 'live',
      fromPeerId: 'host-peer',
      displayName: 'Captain',
      text: 'watch out, ***!',
    });

    // Pending peer cannot chat.
    state.ctx.sender = identity('recent-p');
    state.peers.set('live:recent-p', { ...state.peers.get('recent-request')!, membershipId: 'live:recent-p' });
    expect(() => sendChat(state.ctx, { messageId: 'm-pend', roomId: 'live', peerId: 'recent-p', text: 'hi' })).toThrow(/accepted/);

    // Spoofing another peer's peerId is rejected.
    state.ctx.sender = identity('other-id');
    expect(() => sendChat(state.ctx, { messageId: 'm-spoof', roomId: 'live', peerId: 'peer-1', text: 'hi' })).toThrow(/peer owner/);

    // Accepted peer sends 3 burst messages, 4th is rate-limited, then refills after 1.5s.
    state.ctx.sender = identity('peer-1-id');
    sendChat(state.ctx, { messageId: 'm2', roomId: 'live', peerId: 'peer-1', text: 'one' });
    sendChat(state.ctx, { messageId: 'm3', roomId: 'live', peerId: 'peer-1', text: 'two' });
    sendChat(state.ctx, { messageId: 'm4', roomId: 'live', peerId: 'peer-1', text: 'three' });
    expect(state.chatEvents.at(-1)).toMatchObject({ displayName: 'Scout', text: 'three' });
    expect(() => sendChat(state.ctx, { messageId: 'm5', roomId: 'live', peerId: 'peer-1', text: 'four' })).toThrow(/Slow down/);

    state.ctx.timestamp = timestamp(21_600);
    sendChat(state.ctx, { messageId: 'm6', roomId: 'live', peerId: 'peer-1', text: 'four' });
    expect(state.chatEvents.at(-1)).toMatchObject({ messageId: 'm6', text: 'four' });
  });

  it('prunes expired unmuted rate-limit rows while retaining active mutes', () => {
    const state = context('host-id', 20_000);
    sdk.scheduled[0]()(state.ctx);
    expect(state.rateLimits.has('stale-chatter')).toBe(false);
    expect(state.rateLimits.has('muted-chatter')).toBe(true);
  });
});
