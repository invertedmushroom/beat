import { ScheduleAt, Timestamp, type Identity } from 'spacetimedb';
import { schema, table, t, SenderError, type ReducerCtx } from 'spacetimedb/server';
import {
  CHAT_RATE_ENTRY_TTL_MS,
  consumeRateLimitToken,
  MAX_CHAT_TEXT_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_ROOM_NAME_LENGTH,
  sanitizeChatText,
  validateSafeName,
} from './textModeration';

const ROOM_TTL_MS = 8_000;
const MIGRATION_GRACE_MS = 12_000;
const MIGRATION_PEER_TTL_MS = 12_000;
const SIGNAL_TTL_MS = 120_000;
const PENDING_JOIN_TTL_MS = 60_000;
const MAX_HASH_LENGTH = 128;
const MAX_SIGNAL_PAYLOAD_LENGTH = 64_000;

const hostedRoom = table(
  { name: 'hosted_room', public: true },
  {
    roomId: t.string().primaryKey(),
    hostIdentity: t.identity().index('btree'),
    hostPeerId: t.string().index('btree'),
    name: t.string(),
    rulesetId: t.string(),
    rulesetHash: t.string(),
    contentHash: t.string(),
    mapBundleId: t.string(),
    playerCount: t.u32(),
    maxPlayers: t.u32(),
    transport: t.string(),
    status: t.string().index('btree'),
    createdAt: t.timestamp(),
    lastHeartbeat: t.timestamp().index('btree'),
    epoch: t.u64().default(1n),
    fencingToken: t.u64().default(1n),
    freezeTick: t.u32().default(0),
    migratingSince: t.timestamp().default(Timestamp.UNIX_EPOCH),
    // SDK 2.1 omits empty-string defaults. A space backfills existing rooms
    // with a blank value and cannot match a valid peer ID.
    departedHostPeerId: t.string().default(' '),
    hostDisplayName: t.string().default(' '),
    gameId: t.string().default(' '),
    gameVersion: t.u32().default(0),
  }
);

const hostedRoomPeer = table(
  { name: 'hosted_room_peer', public: true },
  {
    membershipId: t.string().primaryKey(),
    roomId: t.string().index('btree'),
    peerIdentity: t.identity().index('btree'),
    peerId: t.string().index('btree'),
    displayName: t.string(),
    state: t.string().index('btree'),
    joinedAt: t.timestamp(),
    updatedAt: t.timestamp(),
    highestAckedTick: t.u32().default(0),
    meanRttMs: t.u16().default(0),
    isMobile: t.bool().default(false),
    batteryLevelPct: t.u8().default(100),
    workerActive: t.bool().default(true),
  }
);

const hostedRoomSignal = table(
  { name: 'hosted_room_signal', public: true },
  {
    signalId: t.string().primaryKey(),
    roomId: t.string().index('btree'),
    fromPeerId: t.string().index('btree'),
    toPeerId: t.string().index('btree'),
    toIdentity: t.identity().index('btree'),
    signalKind: t.string().index('btree'),
    payloadJson: t.string(),
    createdAt: t.timestamp().index('btree'),
  }
);

const hostedRoomChat = table(
  { name: 'hosted_room_chat', public: true, event: true },
  {
    messageId: t.string(),
    roomId: t.string(),
    fromPeerId: t.string(),
    displayName: t.string(),
    text: t.string(),
    sentAt: t.timestamp(),
  },
);

const chatRateLimit = table(
  { name: 'chat_rate_limit' },
  {
    senderKey: t.string().primaryKey(),
    tokensMilli: t.u32(),
    updatedAtMs: t.u64(),
    mutedUntilMs: t.u64(),
  },
);

// SDK 2.1 binds schedules on the table. The explicit callback type breaks the
// table/schema/reducer inference cycle without changing the installed SDK.
type ScheduledFunction = ReturnType<NonNullable<Parameters<typeof table>[0]['scheduled']>>;
const scheduledSweep = (): ScheduledFunction => sweepHostedRooms as unknown as ScheduledFunction;
const hostedRoomSweep = table(
  { name: 'hosted_room_sweep', scheduled: scheduledSweep },
  { sweepId: t.u64().primaryKey(), scheduledAt: t.scheduleAt() },
);

const spacetimedb = schema({
  hostedRoom,
  hostedRoomPeer,
  hostedRoomSignal,
  hostedRoomChat,
  chatRateLimit,
  hostedRoomSweep,
});
export default spacetimedb;

export const hostedRoomChatHostFilter = spacetimedb.clientVisibilityFilter.sql(
  'SELECT c.* FROM hosted_room_chat c JOIN hosted_room r ON c.room_id = r.room_id WHERE r.host_identity = :sender',
);

export const hostedRoomChatMemberFilter = spacetimedb.clientVisibilityFilter.sql(
  "SELECT c.* FROM hosted_room_chat c JOIN hosted_room_peer p ON c.room_id = p.room_id WHERE p.peer_identity = :sender AND p.state = 'accepted'",
);

export const hostedRoomSignalRecipientFilter = spacetimedb.clientVisibilityFilter.sql(
  'SELECT * FROM hosted_room_signal WHERE to_identity = :sender',
);

export const init = spacetimedb.init((ctx) => {
  ensureDirectorySweep(ctx);
  console.info('Beat room directory ready');
});

// init does not run on an ordinary module update. Seed an existing database
// idempotently on its first connection after the upgrade as well.
export const onConnect = spacetimedb.clientConnected((ctx) => ensureDirectorySweep(ctx));

function ensureDirectorySweep(ctx: ReducerContext): void {
  if (!ctx.db.hostedRoomSweep.sweepId.find(1n)) {
    ctx.db.hostedRoomSweep.insert({ sweepId: 1n, scheduledAt: ScheduleAt.interval(5_000_000n) });
  }
}

export const createHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    hostPeerId: t.string(),
    hostDisplayName: t.string(),
    name: t.string(),
    gameId: t.string(),
    gameVersion: t.u32(),
    rulesetId: t.string(),
    rulesetHash: t.string(),
    contentHash: t.string(),
    mapBundleId: t.string(),
    playerCount: t.u32(),
    maxPlayers: t.u32(),
    transport: t.string(),
    status: t.string(),
    fencingToken: t.u64(),
  },
  (ctx, args) => {
    const cleanRoomName = assertRoomShape(args);
    const cleanHostDisplayName = validateSafeName(args.hostDisplayName, MAX_DISPLAY_NAME_LENGTH, 'displayName');
    ensureDirectorySweep(ctx);
    const existing = ctx.db.hostedRoom.roomId.find(args.roomId);
    if (existing && (existing.hostPeerId !== args.hostPeerId || !sameIdentity(existing.hostIdentity, ctx.sender))) {
      throw new SenderError('Only the room host may replace this room');
    }
    if (existing && existing.status === 'migrating') {
      throw new SenderError('Room is migrating; authority lease revoked');
    }
    if (existing && existing.fencingToken !== args.fencingToken) {
      throw new SenderError('Stale fencing token: host authority already revoked');
    }

    const next = {
      roomId: args.roomId,
      hostPeerId: args.hostPeerId,
      hostDisplayName: cleanHostDisplayName,
      name: cleanRoomName,
      gameId: args.gameId,
      gameVersion: args.gameVersion,
      rulesetId: args.rulesetId,
      rulesetHash: args.rulesetHash,
      contentHash: args.contentHash,
      mapBundleId: args.mapBundleId,
      playerCount: args.playerCount,
      maxPlayers: args.maxPlayers,
      transport: args.transport,
      status: args.status,
      hostIdentity: ctx.sender,
      epoch: existing?.epoch ?? 1n,
      fencingToken: existing?.fencingToken ?? (args.fencingToken > 0n ? args.fencingToken : 1n),
      freezeTick: existing?.freezeTick ?? 0,
      migratingSince: existing?.migratingSince ?? ctx.timestamp,
      departedHostPeerId: existing?.departedHostPeerId ?? '',
      createdAt: existing?.createdAt ?? ctx.timestamp,
      lastHeartbeat: ctx.timestamp,
    };

    if (existing) {
      ctx.db.hostedRoom.roomId.update(next);
    } else {
      ctx.db.hostedRoom.insert(next);
    }
  }
);

export const heartbeatHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    playerCount: t.u32(),
    status: t.string(),
    fencingToken: t.u64(),
    currentTick: t.u32(),
  },
  (ctx, { roomId, playerCount, status, fencingToken, currentTick }) => {
    assertActiveStatus(status);
    const room = requireOwnedRoomWithToken(ctx, roomId, fencingToken);
    if (room.status === 'migrating') {
      throw new SenderError('Room is migrating; host authority suspended');
    }
    ctx.db.hostedRoom.roomId.update({
      ...room,
      playerCount: clampPlayerCount(playerCount, room.maxPlayers),
      status,
      freezeTick: currentTick,
      lastHeartbeat: ctx.timestamp,
    });
  }
);

export const closeHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    fencingToken: t.u64(),
  },
  (ctx, { roomId, fencingToken }) => {
    const room = requireOwnedRoomWithToken(ctx, roomId, fencingToken);
    if (room.status === 'migrating') throw new SenderError('Room is migrating; authority lease revoked');
    removeRoom(ctx, roomId);
  }
);

export const requestJoinHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    peerId: t.string(),
    displayName: t.string(),
  },
  (ctx, { roomId, peerId, displayName }) => {
    const room = requireRoom(ctx, roomId);
    const membershipId = makeMembershipId(roomId, peerId);
    const existing = ctx.db.hostedRoomPeer.membershipId.find(membershipId);
    if (room.status !== 'open' && room.status !== 'full') {
      throw new Error('Room is not open');
    }
    const state = membershipStateForJoin(ctx, existing);
    if (state === 'pending' && (room.status === 'full' || room.playerCount >= room.maxPlayers)) {
      throw new Error('Room is full');
    }
    if (existing && !sameIdentity(existing.peerIdentity, ctx.sender)) {
      throw new SenderError('This peer id is already owned by another identity');
    }

    const next = {
      membershipId,
      roomId,
      peerIdentity: ctx.sender,
      peerId: assertId(peerId, 'peerId'),
      displayName: validateSafeName(displayName, MAX_DISPLAY_NAME_LENGTH, 'displayName'),
      state,
      highestAckedTick: existing?.highestAckedTick ?? 0,
      meanRttMs: existing?.meanRttMs ?? 0,
      isMobile: existing?.isMobile ?? false,
      batteryLevelPct: existing?.batteryLevelPct ?? 100,
      workerActive: existing?.workerActive ?? false,
      joinedAt: existing?.joinedAt ?? ctx.timestamp,
      updatedAt: ctx.timestamp,
    };

    if (existing) {
      ctx.db.hostedRoomPeer.membershipId.update(next);
    } else {
      ctx.db.hostedRoomPeer.insert(next);
    }

    ctx.db.hostedRoom.roomId.update({
      ...room,
      lastHeartbeat: room.lastHeartbeat,
    });
  }
);

export const acceptJoinHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    peerId: t.string(),
    fencingToken: t.u64(),
  },
  (ctx, { roomId, peerId, fencingToken }) => {
    const room = requireOwnedRoomWithToken(ctx, roomId, fencingToken);
    if (room.status === 'migrating') {
      throw new SenderError('Room is migrating; authority lease revoked');
    }
    const membership = requireMembership(ctx, roomId, peerId);
    ctx.db.hostedRoomPeer.membershipId.update({
      ...membership,
      state: 'accepted',
      updatedAt: ctx.timestamp,
    });
  }
);

export const reportPeerTelemetry = spacetimedb.reducer(
  {
    roomId: t.string(),
    peerId: t.string(),
    highestAckedTick: t.u32(),
    meanRttMs: t.u16(),
    isMobile: t.bool(),
    batteryLevelPct: t.u8(),
    workerActive: t.bool(),
  },
  (ctx, args) => {
    const membership = requireMembership(ctx, args.roomId, args.peerId);
    if (!sameIdentity(membership.peerIdentity, ctx.sender)) {
      throw new SenderError('Only the peer owner may report telemetry');
    }
    ctx.db.hostedRoomPeer.membershipId.update({
      ...membership,
      highestAckedTick: args.highestAckedTick,
      meanRttMs: args.meanRttMs,
      isMobile: args.isMobile,
      batteryLevelPct: Math.min(100, args.batteryLevelPct),
      workerActive: args.workerActive,
      updatedAt: ctx.timestamp,
    });
  }
);

const handoffParams = { roomId: t.string(), finalTick: t.u32(), fencingToken: t.u64() };

export const initiateHostMigration = spacetimedb.reducer(handoffParams, (ctx, { roomId, finalTick, fencingToken }) => {
  beginHostMigration(ctx, requireOwnedRoomWithToken(ctx, roomId, fencingToken), finalTick, '');
});

export const passHostingAndLeave = spacetimedb.reducer(handoffParams, (ctx, { roomId, finalTick, fencingToken }) => {
  const room = requireOwnedRoomWithToken(ctx, roomId, fencingToken);
  beginHostMigration(ctx, room, finalTick, room.hostPeerId);
});

function beginHostMigration(ctx: ReducerContext, room: HostedRoomRow, finalTick: number, departedHostPeerId: string): void {
  if (room.status === 'migrating' || room.status === 'closed') throw new SenderError('Room is no longer active');
  if (!hasSurvivingPeer(ctx, room.roomId, Number(ctx.timestamp.toMillis()))) throw new SenderError('No active successor available');
  ctx.db.hostedRoom.roomId.update({
    ...room, status: 'migrating', departedHostPeerId,
    epoch: room.epoch + 1n, fencingToken: room.fencingToken + 1n,
    freezeTick: finalTick || room.freezeTick, migratingSince: ctx.timestamp, lastHeartbeat: ctx.timestamp,
  });
}

export const claimHostAuthority = spacetimedb.reducer(
  {
    roomId: t.string(),
    newHostPeerId: t.string(),
    expectedEpoch: t.u64(),
  },
  (ctx, { roomId, newHostPeerId, expectedEpoch }) => {
    const room = ctx.db.hostedRoom.roomId.find(assertId(roomId, 'roomId'));
    if (!room) {
      throw new Error('Room not found');
    }
    if (room.status !== 'migrating') {
      throw new SenderError('Room is not in migrating state');
    }
    const nowMs = Number(ctx.timestamp.toMillis());
    if (nowMs - Number(room.migratingSince.toMillis()) > MIGRATION_GRACE_MS) {
      throw new Error('Migration window expired');
    }
    if (room.epoch !== expectedEpoch) {
      throw new SenderError('Epoch mismatch: stale host claim');
    }
    const membership = requireMembership(ctx, roomId, newHostPeerId);
    if (!sameIdentity(membership.peerIdentity, ctx.sender)) {
      throw new SenderError('Only the peer owner may claim host authority');
    }
    if (!isActiveSuccessor(membership, nowMs)) {
      throw new SenderError('Only active accepted peers may claim host authority');
    }

    const oldHostPeerId = room.hostPeerId;
    const hostLeft = room.departedHostPeerId === oldHostPeerId;
    const playerCount = hostLeft ? Math.max(1, room.playerCount - 1) : room.playerCount;
    const nextStatus = playerCount >= room.maxPlayers ? 'full' : 'open';
    ctx.db.hostedRoom.roomId.update({
      ...room,
      hostIdentity: ctx.sender,
      hostPeerId: assertId(newHostPeerId, 'newHostPeerId'),
      hostDisplayName: membership.displayName,
      playerCount,
      epoch: room.epoch + 1n,
      fencingToken: room.fencingToken + 1n,
      status: nextStatus,
      lastHeartbeat: ctx.timestamp,
    });
    ctx.db.hostedRoomPeer.membershipId.delete(membership.membershipId);
    if (!hostLeft && oldHostPeerId !== newHostPeerId) reserveFormerHostSeat(ctx, room);
    removePeerSignals(ctx, roomId, oldHostPeerId);
  }
);

export const leaveHostedRoom = spacetimedb.reducer(
  {
    roomId: t.string(),
    peerId: t.string(),
  },
  (ctx, { roomId, peerId }) => {
    const membership = requireMembership(ctx, roomId, peerId);
    if (!sameIdentity(membership.peerIdentity, ctx.sender)) {
      throw new SenderError('Only the peer may leave with this peer id');
    }
    ctx.db.hostedRoomPeer.membershipId.delete(membership.membershipId);
    removePeerSignals(ctx, roomId, peerId);
  }
);

export const sendHostedRoomSignal = spacetimedb.reducer(
  {
    signalId: t.string(),
    roomId: t.string(),
    fromPeerId: t.string(),
    toPeerId: t.string(),
    signalKind: t.string(),
    payloadJson: t.string(),
  },
  (ctx, args) => {
    const room = requireSignalableRoom(ctx, args.roomId);
    assertSignal(args.signalKind, args.payloadJson);

    const senderIsHost = room.hostPeerId === args.fromPeerId && sameIdentity(room.hostIdentity, ctx.sender);
    if (!senderIsHost) {
      const membership = requireMembership(ctx, args.roomId, args.fromPeerId);
      if (!sameIdentity(membership.peerIdentity, ctx.sender)) {
        throw new SenderError('Only the peer owner may send from this peer id');
      }
    }

    const toPeerId = assertId(args.toPeerId, 'toPeerId');
    const toIdentity =
      room.hostPeerId === toPeerId
        ? room.hostIdentity
        : requireMembership(ctx, args.roomId, toPeerId).peerIdentity;

    if (ctx.db.hostedRoomSignal.signalId.find(args.signalId)) {
      return;
    }

    ctx.db.hostedRoomSignal.insert({
      signalId: assertId(args.signalId, 'signalId'),
      roomId: args.roomId,
      fromPeerId: assertId(args.fromPeerId, 'fromPeerId'),
      toPeerId,
      toIdentity,
      signalKind: args.signalKind,
      payloadJson: args.payloadJson,
      createdAt: ctx.timestamp,
    });
  }
);

export const sendHostedRoomChat = spacetimedb.reducer(
  {
    messageId: t.string(),
    roomId: t.string(),
    peerId: t.string(),
    text: t.string(),
  },
  (ctx, args) => {
    const room = requireSignalableRoom(ctx, args.roomId);
    const peerId = assertId(args.peerId, 'peerId');
    const messageId = assertId(args.messageId, 'messageId');

    let displayName: string;
    const senderIsHost = room.hostPeerId === peerId && sameIdentity(room.hostIdentity, ctx.sender);
    if (senderIsHost) {
      displayName = room.hostDisplayName.trim() || peerId.slice(0, MAX_DISPLAY_NAME_LENGTH);
    } else {
      const membership = requireMembership(ctx, args.roomId, peerId);
      if (!sameIdentity(membership.peerIdentity, ctx.sender)) {
        throw new SenderError('Only the peer owner may send chat from this peer id');
      }
      if (membership.state !== 'accepted') {
        throw new SenderError('Only accepted room members may send chat');
      }
      displayName = membership.displayName;
    }

    const nowMs = Number(ctx.timestamp.toMillis());
    const senderKey = ctx.sender.toHexString();
    const existingLimit = ctx.db.chatRateLimit.senderKey.find(senderKey);
    const limitResult = consumeRateLimitToken(
      existingLimit
        ? {
            tokensMilli: existingLimit.tokensMilli,
            updatedAtMs: Number(existingLimit.updatedAtMs),
            mutedUntilMs: Number(existingLimit.mutedUntilMs),
          }
        : undefined,
      nowMs,
    );
    if (!limitResult.allowed) {
      throw new SenderError(`Slow down — try again in ${Math.ceil(limitResult.retryAfterMs / 1000)}s`);
    }

    const { text } = sanitizeChatText(args.text, MAX_CHAT_TEXT_LENGTH);

    const nextLimit = {
      senderKey,
      tokensMilli: limitResult.next.tokensMilli,
      updatedAtMs: BigInt(limitResult.next.updatedAtMs),
      mutedUntilMs: BigInt(limitResult.next.mutedUntilMs),
    };
    if (existingLimit) {
      ctx.db.chatRateLimit.senderKey.update(nextLimit);
    } else {
      ctx.db.chatRateLimit.insert(nextLimit);
    }

    ctx.db.hostedRoomChat.insert({
      messageId,
      roomId: room.roomId,
      fromPeerId: peerId,
      displayName,
      text,
      sentAt: ctx.timestamp,
    });
  },
);

export const pruneHostedRooms = spacetimedb.reducer(ctx => pruneDirectoryRows(ctx));

export const sweepHostedRooms = spacetimedb.reducer(
  { sweep: hostedRoomSweep.rowType },
  (ctx) => pruneDirectoryRows(ctx),
);

function pruneDirectoryRows(ctx: ReducerContext): void {
  const nowMs = Number(ctx.timestamp.toMillis());
  for (const room of ctx.db.hostedRoom.iter()) {
    if (room.status === 'closed') {
      removeRoom(ctx, room.roomId);
      continue;
    }
    if (room.status === 'migrating') {
      const migratingSinceMs = Number((room.migratingSince ?? room.lastHeartbeat).toMillis());
      if (nowMs - migratingSinceMs > MIGRATION_GRACE_MS) {
        removeRoom(ctx, room.roomId);
      }
      continue;
    }
    if (nowMs - Number(room.lastHeartbeat.toMillis()) > ROOM_TTL_MS) {
      if (hasSurvivingPeer(ctx, room.roomId, nowMs)) {
        ctx.db.hostedRoom.roomId.update({
          ...room,
          status: 'migrating',
          departedHostPeerId: '',
          epoch: (room.epoch ?? 1n) + 1n,
          fencingToken: (room.fencingToken ?? 1n) + 1n,
          migratingSince: ctx.timestamp,
        });
      } else {
        removeRoom(ctx, room.roomId);
      }
    }
  }
  for (const peer of ctx.db.hostedRoomPeer.iter()) {
    if (!ctx.db.hostedRoom.roomId.find(peer.roomId) ||
        returnReservationExpired(ctx, peer) ||
        (peer.state === 'pending' && nowMs - Number(peer.updatedAt.toMillis()) > PENDING_JOIN_TTL_MS)) {
      ctx.db.hostedRoomPeer.membershipId.delete(peer.membershipId);
    }
  }
  for (const signal of ctx.db.hostedRoomSignal.iter()) {
    if (nowMs - Number(signal.createdAt.toMillis()) > SIGNAL_TTL_MS) {
      ctx.db.hostedRoomSignal.signalId.delete(signal.signalId);
    }
  }
  for (const entry of ctx.db.chatRateLimit.iter()) {
    if (nowMs - Number(entry.updatedAtMs) > CHAT_RATE_ENTRY_TTL_MS && Number(entry.mutedUntilMs) <= nowMs) {
      ctx.db.chatRateLimit.senderKey.delete(entry.senderKey);
    }
  }
}

function removePeerSignals(ctx: ReducerContext, roomId: string, peerId: string): void {
  for (const signal of ctx.db.hostedRoomSignal.roomId.filter(roomId)) {
    if (signal.fromPeerId === peerId || signal.toPeerId === peerId) {
      ctx.db.hostedRoomSignal.signalId.delete(signal.signalId);
    }
  }
}

function reserveFormerHostSeat(ctx: ReducerContext, room: HostedRoomRow): void {
  const membershipId = makeMembershipId(room.roomId, room.hostPeerId);
  const reservation = {
    membershipId,
    roomId: room.roomId,
    peerId: room.hostPeerId,
    peerIdentity: room.hostIdentity,
    displayName: (room.hostDisplayName.trim() || room.hostPeerId).slice(0, MAX_DISPLAY_NAME_LENGTH),
    state: 'returning',
    highestAckedTick: 0,
    meanRttMs: 0,
    isMobile: false,
    batteryLevelPct: 100,
    workerActive: false,
    joinedAt: ctx.timestamp,
    updatedAt: ctx.timestamp,
  };
  const peers = ctx.db.hostedRoomPeer;
  if (peers.membershipId.find(membershipId)) peers.membershipId.update(reservation);
  else peers.insert(reservation);
}

function returnReservationExpired(ctx: ReducerContext, peer: HostedRoomPeerRow): boolean {
  return peer.state === 'returning' && ctx.timestamp.toMillis() - peer.joinedAt.toMillis() > BigInt(PENDING_JOIN_TTL_MS);
}

function membershipStateForJoin(ctx: ReducerContext, peer: HostedRoomPeerRow | null): string {
  if (peer?.state === 'accepted') return 'accepted';
  if (peer?.state === 'returning' && !returnReservationExpired(ctx, peer)) return 'returning';
  return 'pending';
}

function isActiveSuccessor(peer: HostedRoomPeerRow, nowMs: number): boolean {
  return peer.state === 'accepted' && peer.workerActive && nowMs - Number(peer.updatedAt.toMillis()) <= MIGRATION_PEER_TTL_MS;
}

function hasSurvivingPeer(ctx: ReducerContext, roomId: string, nowMs: number): boolean {
  for (const peer of ctx.db.hostedRoomPeer.roomId.filter(roomId)) {
    if (isActiveSuccessor(peer, nowMs)) return true;
  }
  return false;
}

function assertRoomShape(room: {
  roomId: string;
  hostPeerId: string;
  name: string;
  gameId: string;
  gameVersion: number;
  rulesetId: string;
  rulesetHash: string;
  contentHash: string;
  mapBundleId: string;
  playerCount: number;
  maxPlayers: number;
  transport: string;
  status: string;
}): string {
  assertId(room.roomId, 'roomId');
  assertId(room.hostPeerId, 'hostPeerId');
  assertId(room.gameId, 'gameId');
  if (room.gameVersion === 0) throw new SenderError('gameVersion must be positive');
  assertHash(room.rulesetHash, 'rulesetHash');
  assertHash(room.contentHash, 'contentHash');
  const cleanName = validateSafeName(room.name, MAX_ROOM_NAME_LENGTH, 'name');
  clampText(room.rulesetId, MAX_HASH_LENGTH, 'rulesetId');
  clampText(room.mapBundleId, MAX_HASH_LENGTH, 'mapBundleId');
  if (room.transport !== 'webrtc') {
    throw new Error('Only WebRTC rooms are supported');
  }
  assertActiveStatus(room.status);
  if (room.maxPlayers < 1 || room.maxPlayers > 32) {
    throw new Error('maxPlayers must be between 1 and 32');
  }
  if (room.playerCount < 1 || room.playerCount > room.maxPlayers) {
    throw new Error('playerCount must fit the room capacity');
  }
  return cleanName;
}

function requireOwnedRoom(ctx: ReducerContext, roomId: string): HostedRoomRow {
  const room = requireRoom(ctx, roomId);
  if (!sameIdentity(room.hostIdentity, ctx.sender)) {
    throw new SenderError('Only the room host may change this room');
  }
  return room;
}

function requireOwnedRoomWithToken(ctx: ReducerContext, roomId: string, fencingToken: bigint): HostedRoomRow {
  const room = requireOwnedRoom(ctx, roomId);
  if (room.fencingToken !== fencingToken) {
    throw new SenderError('Stale fencing token: host authority already revoked');
  }
  return room;
}

function requireSignalableRoom(ctx: ReducerContext, roomId: string): HostedRoomRow {
  const room = ctx.db.hostedRoom.roomId.find(assertId(roomId, 'roomId'));
  if (!room || room.status === 'closed') {
    throw new Error('Room not found or closed');
  }
  const nowMs = Number(ctx.timestamp.toMillis());
  if (room.status === 'migrating') {
    const migratingSinceMs = Number((room.migratingSince ?? room.lastHeartbeat).toMillis());
    if (nowMs - migratingSinceMs > MIGRATION_GRACE_MS) {
      throw new Error('Room migration expired');
    }
    return room;
  }
  if (nowMs - Number(room.lastHeartbeat.toMillis()) > ROOM_TTL_MS) {
    throw new Error('Room not found or expired');
  }
  return room;
}

function requireRoom(ctx: ReducerContext, roomId: string): HostedRoomRow {
  const room = ctx.db.hostedRoom.roomId.find(assertId(roomId, 'roomId'));
  if (!room || Number(ctx.timestamp.toMillis() - room.lastHeartbeat.toMillis()) > ROOM_TTL_MS) {
    throw new Error('Room not found or expired');
  }
  return room;
}

function requireMembership(ctx: ReducerContext, roomId: string, peerId: string): HostedRoomPeerRow {
  const membership = ctx.db.hostedRoomPeer.membershipId.find(makeMembershipId(roomId, peerId));
  if (!membership) {
    throw new Error('Peer has not requested this room');
  }
  return membership;
}

function removeRoom(ctx: ReducerContext, roomId: string): void {
  ctx.db.hostedRoom.roomId.delete(roomId);
  ctx.db.hostedRoomPeer.roomId.delete(roomId);
  ctx.db.hostedRoomSignal.roomId.delete(roomId);
}

function assertSignal(kind: string, payloadJson: string): void {
  if (kind !== 'offer' && kind !== 'answer' && kind !== 'ice') {
    throw new Error('Unsupported signal kind');
  }
  if (payloadJson.length === 0 || payloadJson.length > MAX_SIGNAL_PAYLOAD_LENGTH) {
    throw new Error('Signal payload is empty or too large');
  }
  JSON.parse(payloadJson);
}

function assertActiveStatus(status: string): void {
  if (status !== 'open' && status !== 'full' && status !== 'closed') {
    throw new Error('Unsupported active room status');
  }
}

function assertHash(value: string, label: string): string {
  return clampText(value, MAX_HASH_LENGTH, label);
}

function assertId(value: string, label: string): string {
  const id = clampText(value, 96, label);
  if (!/^[a-zA-Z0-9:_-]+$/.test(id)) {
    throw new Error(`${label} may only contain letters, numbers, colon, dash, and underscore`);
  }
  return id;
}

function clampText(value: string, maxLength: number, label: string): string {
  const text = value.trim();
  if (text.length === 0 || text.length > maxLength) {
    throw new Error(`${label} must be 1-${maxLength} characters`);
  }
  return text;
}

function clampPlayerCount(playerCount: number, maxPlayers: number): number {
  return Math.min(Math.max(1, playerCount), maxPlayers);
}

function makeMembershipId(roomId: string, peerId: string): string {
  return `${assertId(roomId, 'roomId')}:${assertId(peerId, 'peerId')}`;
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.isEqual(right);
}

type ReducerContext = ReducerCtx<typeof spacetimedb.schemaType>;
type HostedRoomRow = NonNullable<ReturnType<ReducerContext['db']['hostedRoom']['roomId']['find']>>;
type HostedRoomPeerRow = NonNullable<ReturnType<ReducerContext['db']['hostedRoomPeer']['membershipId']['find']>>;
