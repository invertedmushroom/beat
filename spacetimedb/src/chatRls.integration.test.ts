import { describe, expect, it } from 'vitest';
import { DbConnection, tables } from '../../src/module_bindings';

const STDB_TEST_URI = process.env.STDB_TEST_URI;
const STDB_TEST_DB = process.env.STDB_TEST_DB ?? 'beat-rooms-local';

function connectClient(uri: string, db: string): Promise<DbConnection> {
  return new Promise<DbConnection>((resolve, reject) => {
    DbConnection.builder()
      .withUri(uri)
      .withDatabaseName(db)
      .onConnect((conn) => resolve(conn))
      .onConnectError((_ctx, err) => reject(err))
      .build();
  });
}

function subscribeChat(
  conn: DbConnection,
  roomId: string,
  received: Array<{ displayName: string; text: string }>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    conn.db.hostedRoomChat.onInsert((_ctx, row) => {
      received.push({ displayName: row.displayName, text: row.text });
    });
    conn
      .subscriptionBuilder()
      .onApplied(() => resolve())
      .onError((ctx) => reject(new Error(String(ctx.event))))
      .subscribe(tables.hostedRoomChat.where((row) => row.roomId.eq(roomId)));
  });
}

function subscribeAllSignals(
  conn: DbConnection,
  received: Array<{ signalId: string; toPeerId: string }>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    conn.db.hostedRoomSignal.onInsert((_ctx, row) => {
      received.push({ signalId: row.signalId, toPeerId: row.toPeerId });
    });
    conn
      .subscriptionBuilder()
      .onApplied(() => resolve())
      .onError((ctx) => reject(new Error(String(ctx.event))))
      .subscribe(tables.hostedRoomSignal);
  });
}

describe.runIf(Boolean(STDB_TEST_URI))('live SpacetimeDB row-level security for chat and signals', () => {
  it('delivers room chat and WebRTC signals only to authorized recipients, blocking outsiders and other peers', async () => {
    const uri = STDB_TEST_URI!;
    const roomId = `room-rls-${Date.now()}`;

    const [host, member, pending, outsider] = await Promise.all([
      connectClient(uri, STDB_TEST_DB),
      connectClient(uri, STDB_TEST_DB),
      connectClient(uri, STDB_TEST_DB),
      connectClient(uri, STDB_TEST_DB),
    ]);

    const hostMsgs: Array<{ displayName: string; text: string }> = [];
    const memberMsgs: Array<{ displayName: string; text: string }> = [];
    const pendingMsgs: Array<{ displayName: string; text: string }> = [];
    const outsiderMsgs: Array<{ displayName: string; text: string }> = [];
    const hostSignals: Array<{ signalId: string; toPeerId: string }> = [];
    const memberSignals: Array<{ signalId: string; toPeerId: string }> = [];
    const pendingSignals: Array<{ signalId: string; toPeerId: string }> = [];
    const outsiderSignals: Array<{ signalId: string; toPeerId: string }> = [];

    try {
      await host.reducers.createHostedRoom({
        roomId,
        hostPeerId: 'peer-host',
        hostDisplayName: 'Captain',
        name: 'RLS Room',
        gameId: 'arena-classic',
        gameVersion: 1,
        rulesetId: 'default',
        rulesetHash: 'rh',
        contentHash: 'ch',
        mapBundleId: 'map',
        playerCount: 1,
        maxPlayers: 4,
        transport: 'webrtc',
        status: 'open',
        fencingToken: 1n,
      });

      await member.reducers.requestJoinHostedRoom({ roomId, peerId: 'peer-member', displayName: 'Scout' });
      await host.reducers.acceptJoinHostedRoom({ roomId, peerId: 'peer-member', fencingToken: 1n });
      await pending.reducers.requestJoinHostedRoom({ roomId, peerId: 'peer-pending', displayName: 'Waiting' });
      // Even if an outsider opens a decoy room reusing the victim's hostPeerId, they must not see victim signals.
      await outsider.reducers.createHostedRoom({
        roomId: `${roomId}-decoy`,
        hostPeerId: 'peer-host',
        hostDisplayName: 'Decoy',
        name: 'Decoy Room',
        gameId: 'arena-classic',
        gameVersion: 1,
        rulesetId: 'default',
        rulesetHash: 'rh',
        contentHash: 'ch',
        mapBundleId: 'map',
        playerCount: 1,
        maxPlayers: 4,
        transport: 'webrtc',
        status: 'open',
        fencingToken: 1n,
      });

      await Promise.all([
        subscribeChat(host, roomId, hostMsgs),
        subscribeChat(member, roomId, memberMsgs),
        subscribeChat(pending, roomId, pendingMsgs),
        subscribeChat(outsider, roomId, outsiderMsgs),
        subscribeAllSignals(host, hostSignals),
        subscribeAllSignals(member, memberSignals),
        subscribeAllSignals(pending, pendingSignals),
        subscribeAllSignals(outsider, outsiderSignals),
      ]);

      await host.reducers.sendHostedRoomChat({
        messageId: `msg-1-${Date.now()}`,
        roomId,
        peerId: 'peer-host',
        text: 'Scunthorpe Shiitake fuck!',
      });
      await member.reducers.sendHostedRoomChat({
        messageId: `msg-2-${Date.now()}`,
        roomId,
        peerId: 'peer-member',
        text: 'copy that',
      });

      const sigToHost = `sig-host-${Date.now()}`;
      const sigToMember = `sig-member-${Date.now()}`;
      await member.reducers.sendHostedRoomSignal({
        signalId: sigToHost,
        roomId,
        fromPeerId: 'peer-member',
        toPeerId: 'peer-host',
        signalKind: 'offer',
        payloadJson: JSON.stringify({ sdp: 'v=0' }),
      });
      await host.reducers.sendHostedRoomSignal({
        signalId: sigToMember,
        roomId,
        fromPeerId: 'peer-host',
        toPeerId: 'peer-member',
        signalKind: 'answer',
        payloadJson: JSON.stringify({ sdp: 'v=0' }),
      });

      await expect.poll(() => hostMsgs.length).toBe(2);
      await expect.poll(() => memberMsgs.length).toBe(2);
      await expect.poll(() => hostSignals.length).toBe(1);
      await expect.poll(() => memberSignals.length).toBe(1);
      // Allow time for any unauthorized event delivery before asserting isolation.
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(hostMsgs).toEqual([
        { displayName: 'Captain', text: 'Scunthorpe Shiitake ***!' },
        { displayName: 'Scout', text: 'copy that' },
      ]);
      expect(memberMsgs).toEqual(hostMsgs);
      expect(pendingMsgs).toEqual([]);
      expect(outsiderMsgs).toEqual([]);

      // Signals (containing SDP/ICE IPs) are visible only to their intended recipient.
      expect(hostSignals).toEqual([{ signalId: sigToHost, toPeerId: 'peer-host' }]);
      expect(memberSignals).toEqual([{ signalId: sigToMember, toPeerId: 'peer-member' }]);
      expect(pendingSignals).toEqual([]);
      expect(outsiderSignals).toEqual([]);
    } finally {
      await host.reducers.closeHostedRoom({ roomId, fencingToken: 1n }).catch(() => {});
      await outsider.reducers.closeHostedRoom({ roomId: `${roomId}-decoy`, fencingToken: 1n }).catch(() => {});
      host.disconnect();
      member.disconnect();
      pending.disconnect();
      outsider.disconnect();
    }
  }, 15_000);
});
