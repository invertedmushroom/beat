# STDB Control Plane

Beat's PWA-hosted mode keeps per-frame state out of SpacetimeDB. STDB is the room directory, host identity record, join ledger, and WebRTC signaling mailbox. The implemented module is TypeScript in `spacetimedb/src/index.ts`; generated browser bindings are in `src/module_bindings/`.

## Tables

Table names and reducer names are shown here using the module's snake_case schema names. Generated TypeScript bindings expose camelCase accessors for the same tables and reducers.

`hosted_room`

- `room_id: String`
- `host_identity: Identity` (indexed)
- `host_peer_id: String`
- `host_display_name: String`
- `name: String`
- `game_id: String`
- `game_version: u32`
- `ruleset_id: String`
- `ruleset_hash: String`
- `content_hash: String`
- `map_bundle_id: String`
- `player_count: u32`
- `max_players: u32`
- `transport: String`
- `status: String`
- `created_at: Timestamp`
- `last_heartbeat: Timestamp`

`hosted_room_peer`

- `membership_id: String`
- `room_id: String`
- `peer_identity: Identity` (indexed)
- `peer_id: String`
- `display_name: String`
- `state: String`
- `joined_at: Timestamp`
- `updated_at: Timestamp`

`hosted_room_signal` *(row-level security)*

- `signal_id: String`
- `room_id: String`
- `from_peer_id: String`
- `to_peer_id: String`
- `to_identity: Identity` (indexed, resolved server-side from the room host or `hosted_room_peer` membership)
- `signal_kind: String`
- `payload_json: String`
- `created_at: Timestamp`

A `clientVisibilityFilter` SQL rule restricts reads of `hosted_room_signal` strictly to the resolved recipient (`to_identity = :sender`), preventing outsiders and other peers from reading SDP/ICE payloads.

`hosted_room_chat` *(public event table, row-level security)*

- `message_id: String`
- `room_id: String`
- `from_peer_id: String`
- `display_name: String`
- `text: String`
- `sent_at: Timestamp`

Two `clientVisibilityFilter` SQL rules restrict reads of `hosted_room_chat` to the room host (`hosted_room.host_identity = :sender`) or an accepted member (`hosted_room_peer.peer_identity = :sender AND state = 'accepted'`).

`chat_rate_limit` *(private table)*

- `sender_key: String`
- `tokens_milli: u32`
- `updated_at_ms: u64`
- `muted_until_ms: u64`

## Reducers

- `create_hosted_room(...)`
- `heartbeat_hosted_room(room_id, player_count, status, fencing_token, current_tick)`
- `close_hosted_room(room_id, fencing_token)`
- `request_join_hosted_room(room_id, peer_id, display_name)`
- `accept_join_hosted_room(room_id, peer_id, fencing_token)`
- `leave_hosted_room(room_id, peer_id)`
- `send_hosted_room_signal(signal_id, room_id, from_peer_id, to_peer_id, signal_kind, payload_json)`
- `send_hosted_room_chat(message_id, room_id, peer_id, text)`
- `prune_hosted_rooms()`

## Direct Browser Adapter

`src/rooms/spacetimeDirectory.ts` connects with generated `DbConnection` bindings:

- subscribes to `hosted_room` for the server selector
- calls the owner-checked `createHostedRoom` upsert on advertisements, including lease renewal and restoration after suspension
- calls `requestJoinHostedRoom` before a client sends an offer when the backend supports join recording
- calls `acceptJoinHostedRoom` when the host answers
- subscribes to `hosted_room_signal` rows addressed to the local peer id
- subscribes to `hosted_room_chat` rows for the active room and sends free-text messages via `sendHostedRoomChat` (never auto-retrying on disconnect)
- stores the STDB anonymous auth token in `localStorage`

Set these build env vars for GitHub Pages:

```powershell
VITE_DIRECTORY_DRIVER=spacetime
VITE_STDB_URI=https://maincloud.spacetimedb.com
VITE_STDB_DATABASE=beat-rooms
```

Those env vars only configure the directory and signaling mailbox. They do not provide WebRTC relay. For public/mobile-friendly hosting, also configure either `VITE_ICE_SERVERS_URL` or explicit TURN env vars so peers on restrictive networks can complete ICE.

## Optional HTTP/SSE Edge Contract

`src/rooms/httpDirectory.ts` still supports this transport shape. An edge service can map each route directly to the reducers/tables above.

- `GET /rooms -> RoomInfo[]`
- `PUT /rooms/:room_id` with a `RoomInfo` JSON body
- `DELETE /rooms/:room_id`
- `POST /signals` with a `RoomSignal` JSON body
- `GET /signals?peerId=... -> RoomSignal[]`
- `GET /events?peerId=...` as Server-Sent Events with `{ type: "rooms", rooms }` or `{ type: "signal", signal }`

## Rules

- The host identity owns room metadata.
- `create_hosted_room` and `request_join_hosted_room` validate room and display names against the shared whole-word text moderation policy (`spacetimedb/src/textModeration.ts`) and reject disallowed names.
- `send_hosted_room_chat` checks host or accepted-peer membership, enforces the token-bucket rate limit in `chat_rate_limit`, masks disallowed words with `***`, and publishes a transient row to `hosted_room_chat`. Run `STDB_TEST_URI=http://127.0.0.1:3000 npx vitest run spacetimedb/src/chatRls.integration.test.ts` against a local published database to verify live RLS isolation.
- `request_join_hosted_room` rejects new join attempts when the room is already full.
- Signal reducers verify that the sender identity owns the source peer id, or owns the host peer id for the room.
- All three directories carry `gameId`, `gameVersion` and `contentHash` in `RoomInfo`. An HTTP service must preserve those fields in its listings and SSE updates. After connecting over WebRTC, the client validates the welcome setup and checks all three fields before accepting gameplay.
- STDB does not store live snapshots or full rules JSON; WebRTC data channels carry host rules, inputs, and snapshots.
- STDB carries SDP/ICE signaling only; it does not relay gameplay traffic. Network traversal still depends on the configured ICE servers.
- Signaling payloads should never contain gameplay secrets. They are short-lived SDP/ICE messages. A private `hosted_room_sweep` schedule prunes expired rooms, pending joins, orphan peers, and signals without a browser. `prune_hosted_rooms` remains available for refreshes. See [networking.md](networking.md#room-lifecycle) for lease and expiry semantics.
