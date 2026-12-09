# Hosted Room Protocol Contract

- **Status:** Implemented
- **Owning Modules:** `src/net/messages.ts`, `src/net/webrtc.ts`, `src/net/snapshotCodec.ts`

## 1. Scope & Authority Boundary

This contract covers the WebRTC seam between the host browser and each client browser.

The host's worker is the authority for:

- entity spawn and removal
- collision, movement mode, and facing
- hit detection
- ability cooldowns, charge timing, ability effects, HP, death, and respawn
- the tick number
- snapshot publication

A peer is the authority only for its own input stream. The host advertises setup hashes and each client checks them. No server enforces rules or detects a modified host.

The client creates four data channels. The host accepts them by label.

| Label | Delivery | Carries |
| :--- | :--- | :--- |
| `beat-control` | Reliable, ordered | JSON control messages, clock exchange, quick chat |
| `beat-input` | Unordered, one retransmit | Client input |
| `beat-snapshot` | Unordered, no retransmit | Binary snapshot deltas |
| `beat-keyframe` | Reliable, ordered | Binary keyframes |

[`src/net/messages.ts`](../../src/net/messages.ts) owns the message types `ClientToHostMessage` and `HostToClientMessage` and their validators. [`src/engine/protocol.ts`](../../src/engine/protocol.ts) owns `PlayerInput` and `EngineSnapshot`. [`src/ui/chat/presets.ts`](../../src/ui/chat/presets.ts) owns the quick-chat preset IDs. Read the shapes there. The [networking guide](../guide/networking.md#quantized-snapshots-and-acknowledged-baselines) owns the packet layout, size limits, and recovery timing.

## 2. Behavioral Invariants

1. **Wire version.** `hello` and `welcome` both carry `snapshotWireVersion`. Each validator rejects a value other than `SNAPSHOT_WIRE_VERSION`.
2. **Setup identity before decoding.** The host sends the versioned setup `{ gameId, version, config }` in `welcome`. The client validates the setup through the game registry and hashes the result. The selected room advertisement, the room in `welcome`, and the validated setup must agree on `gameId`, `gameVersion`, and `contentHash`. For a welcome that carries only a ruleset, `rulesetHash` must also agree. The client creates its `SnapshotDecoder` only after that check passes. A reconnect keeps the originally selected room identity.
3. **Keyframe after welcome.** After the client creates its decoder, the client sends `snapshot-ack` with tick `-1`. The host sends the first keyframe on `beat-keyframe` only after that acknowledgement.
4. **Acknowledged baselines.** The host encodes each delta against the last tick that this client acknowledged. See [acknowledged baselines](../guide/networking.md#quantized-snapshots-and-acknowledged-baselines).
5. **Wire fencing.** Every live packet carries the host's 64-bit fencing token. A decoder drops a packet whose token is below its minimum. See [host migration](../guide/networking.md#split-brain-safe-host-migration).
6. **Input shape.** The host accepts an `input` message only when `isPlayerInput()` passes for the input and for every redundant input. `MAX_REDUNDANT_INPUTS` and `MAX_INPUT_EVENTS` in `src/net/messages.ts` bound the arrays.
7. **Name policy.** On `hello`, the host validates `displayName` with the same policy as the directory. The host locks the accepted name for that peer and stamps it on quick-chat relays.
8. **Quick chat.** The host relays only preset IDs from the allowlist and rate-limits each peer.
9. **Legacy Arena welcome.** The decoder accepts a welcome that carries a top-level `ruleset` and no `setup`. When both are present, they must describe the same rules.

## 3. Failure & Recovery Semantics

- **Room full.** The host sends `notice` (`room is full`), then `host-closed`, and closes that peer session. A peer that already holds a player slot or a restored reservation is exempt.
- **Disallowed display name.** The host sends `notice` with the reason, then `host-closed`, and closes that peer session.
- **Invalid setup in `welcome`.** `decodeHostMessage()` returns no message and reports the reason. The client does not join.
- **Setup differs from the advertisement.** The client disconnects with `Match setup differs from the advertised room` and acknowledges no snapshot.
- **No first snapshot.** When no host message arrives before the first-snapshot timeout, the client disconnects and reports a connection timeout.
- **Missing baseline.** The client requests a keyframe with `snapshot-ack` tick `-1`.
- **Malformed message.** A validator returns no message and the receiver ignores the payload.
- **Host closes or migrates.** `host-closed` ends the session. In a SpacetimeDB room, a host migration keeps the match running. See the [control plane contract](stdb-control-plane.md#2-behavioral-invariants).

## 4. Verification Surface

- `src/net/messages.test.ts` — control message decode guards (`hello`, `welcome`, `input`, `quick-chat`).
- `src/net/webrtc.test.ts` — setup mismatch before any acknowledgement, input pacing, keyframe bounds, promotion roster, quick-chat relay and rate limit.
- `src/net/transport.test.ts` — control message validation, acknowledged baselines, fragment reassembly, keyframe recovery.
- `src/net/hostMigration.test.ts` — stale fencing tokens, 64-bit tokens across fragments.
- `tests/host-handoff.spec.ts`, `tests/game-launch.spec.ts`, `tests/chat.spec.ts` — browser-level join, handoff, quick chat, and name rejection.
