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

describe.runIf(Boolean(STDB_TEST_URI))('live SpacetimeDB hosted_room_chat row-level security', () => {
  it('delivers room chat only to host and accepted members, blocking pending joiners and outsiders', async () => {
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

      await Promise.all([
        subscribeChat(host, roomId, hostMsgs),
        subscribeChat(member, roomId, memberMsgs),
        subscribeChat(pending, roomId, pendingMsgs),
        subscribeChat(outsider, roomId, outsiderMsgs),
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

      await expect.poll(() => hostMsgs.length).toBe(2);
      await expect.poll(() => memberMsgs.length).toBe(2);
      // Allow time for any unauthorized event delivery before asserting isolation.
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(hostMsgs).toEqual([
        { displayName: 'Captain', text: 'Scunthorpe Shiitake ***!' },
        { displayName: 'Scout', text: 'copy that' },
      ]);
      expect(memberMsgs).toEqual(hostMsgs);
      expect(pendingMsgs).toEqual([]);
      expect(outsiderMsgs).toEqual([]);
    } finally {
      await host.reducers.closeHostedRoom({ roomId, fencingToken: 1n }).catch(() => {});
      host.disconnect();
      member.disconnect();
      pending.disconnect();
      outsider.disconnect();
    }
  }, 15_000);
});
