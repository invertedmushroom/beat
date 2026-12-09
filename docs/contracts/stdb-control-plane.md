# SpacetimeDB Control Plane Contract

- **Status:** Implemented
- **Owning Modules:** `spacetimedb/src/index.ts`, `spacetimedb/src/textModeration.ts`, `src/rooms/spacetimeDirectory.ts`

## 1. Scope & Authority Boundary

SpacetimeDB is the room directory, host identity record, join ledger, WebRTC signaling mailbox, and room chat relay. SpacetimeDB stores no snapshots, inputs, or rules JSON. WebRTC data channels carry those. SpacetimeDB relays no gameplay traffic, so network traversal still depends on the configured ICE servers.

[`spacetimedb/src/index.ts`](../../spacetimedb/src/index.ts) owns the table columns, reducer signatures, and visibility filters. Read them there. `npm run stdb:generate` writes the browser bindings to `src/module_bindings/`. The bindings expose camelCase accessors for the snake_case names below.

| Table | Holds | Read access |
| :--- | :--- | :--- |
| `hosted_room` | Room advertisement, host identity, `epoch`, `fencingToken`, migration state | Public |
| `hosted_room_peer` | Join requests, accepted peers, successor telemetry | Public |
| `hosted_room_signal` | Offer, answer, and ICE payloads | The resolved recipient only |
| `hosted_room_chat` | Chat messages as an event table. Rows are broadcast and not stored. | The room host and accepted members |
| `chat_rate_limit` | One token bucket per sender identity | Private |
| `hosted_room_sweep` | The sweep schedule row | Private |

[`src/rooms/spacetimeDirectory.ts`](../../src/rooms/spacetimeDirectory.ts) implements `RoomDirectory` on the generated `DbConnection`. It stores the anonymous auth token in `localStorage`. The [README](../../README.md#rooms-across-devices) owns the environment setup.

## 2. Behavioral Invariants

1. **Room ownership.** Only the identity and host peer ID that created a room can replace its row through `createHostedRoom`.
2. **Host-mutation fencing.** `createHostedRoom` on an existing row, `heartbeatHostedRoom`, `closeHostedRoom`, `acceptJoinHostedRoom`, `initiateHostMigration`, and `passHostingAndLeave` require the room's current `fencingToken`. A former host tab that shares the browser identity cannot mutate its successor's room.
3. **Migration suspends host authority.** While `status` is `migrating`, `createHostedRoom`, `heartbeatHostedRoom`, `closeHostedRoom`, and `acceptJoinHostedRoom` reject the caller.
4. **Migration requires a successor.** `initiateHostMigration` and `passHostingAndLeave` reject when no accepted peer reported recent telemetry. A successful call sets `status` to `migrating` and increments `epoch` and `fencingToken`.
5. **Single-winner host claim.** `claimHostAuthority` succeeds only when the room is migrating, the grace window is open, `room.epoch` equals `expectedEpoch`, and the caller owns an active accepted peer. A successful claim increments `epoch` and `fencingToken` in the same transaction, so one claim wins per epoch.
6. **Peer ID ownership.** A peer ID belongs to the identity that first joined with it. `requestJoinHostedRoom`, `leaveHostedRoom`, `reportPeerTelemetry`, `sendHostedRoomSignal`, and `sendHostedRoomChat` reject another identity that uses the peer ID.
7. **Capacity.** `requestJoinHostedRoom` rejects a new join when the room is full or is neither `open` nor `full`.
8. **Signal privacy.** `sendHostedRoomSignal` resolves `to_identity` from the host row or the membership row. A visibility filter restricts reads of `hosted_room_signal` to that recipient.
9. **Signal idempotency.** `sendHostedRoomSignal` ignores a repeated `signalId`.
10. **Chat membership and privacy.** `sendHostedRoomChat` accepts the room host or an accepted member. Two visibility filters restrict reads to the room host and accepted members.
11. **Chat limits.** `sendHostedRoomChat` enforces the token bucket in `chat_rate_limit` and masks disallowed words with `***`.
12. **Name policy.** `createHostedRoom` and `requestJoinHostedRoom` validate room and display names against the whole-word policy in `spacetimedb/src/textModeration.ts` and reject disallowed names.
13. **Setup identity.** Every directory carries `gameId`, `gameVersion`, and `contentHash` in `RoomInfo`. The client checks all three after connecting. See the [hosted room protocol](hosted-room-protocol.md#2-behavioral-invariants).

Signaling payloads are short-lived SDP and ICE messages. Keep gameplay secrets out of them.

## 3. Failure & Recovery Semantics

- **Lapsed host with a live peer.** The sweep sets the room to `migrating` and increments `epoch` and `fencingToken`. The sweep deletes the room only when no active accepted peer exists.
- **Unclaimed migration.** After the grace window, `claimHostAuthority` rejects with `Migration window expired` and the sweep removes the room.
- **Stale host.** A mutation with an old `fencingToken` rejects with `Stale fencing token`.
- **Suspended host returns.** `createHostedRoom` is an owner-checked upsert. A host restores a swept lease by advertising again with its current token.
- **Module update on an existing database.** `init` does not run on an update. `clientConnected` and `createHostedRoom` seed the sweep schedule idempotently.
- **Expiry.** The sweep removes expired rooms, orphan peers, pending joins, signals, and idle rate-limit rows. `pruneHostedRooms` runs the same pass on demand. The [networking guide](../guide/networking.md#room-lifecycle) owns the lease and expiry durations and the successor ranking.
- **Chat send fails.** The browser adapter does not retry a chat message after a disconnect.
- **Schema change.** Publish the module before deploying a client built against the new row layout. A mismatched client shows an empty lobby.

## 4. Verification Surface

- `spacetimedb/src/index.test.ts` — reducer rules.
- `spacetimedb/src/textModeration.test.ts` — name policy, masking, rate limit.
- `src/net/hostMigration.test.ts` — successor ranking and claim backoff.
- `spacetimedb/src/chatRls.integration.test.ts` — live visibility filters for chat and signals. The suite runs only when `STDB_TEST_URI` is set:

```powershell
npm run stdb:publish:local
$env:STDB_TEST_URI = 'http://127.0.0.1:3000'; npx vitest run spacetimedb/src/chatRls.integration.test.ts
```

## 5. HTTP/SSE Edge Adapter

[`src/rooms/httpDirectory.ts`](../../src/rooms/httpDirectory.ts) speaks to an edge service that this repository does not implement. A service maps each route to the reducers above and preserves `gameId`, `gameVersion`, and `contentHash` in listings and events.

- `GET /rooms` returns `RoomInfo[]`
- `PUT /rooms/:roomId` with a `RoomInfo` body
- `DELETE /rooms/:roomId`
- `POST /signals` with a `RoomSignal` body
- `GET /signals?peerId=...` returns `RoomSignal[]`
- `GET /events?peerId=...` as Server-Sent Events: `{ type: "rooms", rooms }` or `{ type: "signal", signal }`

The local and HTTP directories keep no join ledger. They provide discovery and offer, answer, and ICE delivery.
