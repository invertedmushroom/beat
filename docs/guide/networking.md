# Networking

This document describes current host/client networking architecture, WebRTC flow, room directory interfaces, and STDB reducer interaction.

## High-level architecture

Beat uses a peer-hosted WebRTC architecture:

- The host runs the authoritative simulation and broadcasts snapshots.
- Clients send input to the host.
- Room discovery and signaling are separate from the live snapshot transport.

### Directory interfaces

[`src/rooms/directory.ts`](../../src/rooms/directory.ts) defines the shared `RoomDirectory` API. Read the method list there.

- Every backend implements room advertisement, listing, subscription, signaling, and `destroy()`.
- Optional methods cover the join ledger (`requestJoinRoom`, `leaveRoom`), heartbeats, chat, peer telemetry, and host migration (`subscribeRoomPeers`, `reportPeerTelemetry`, `initiateHostMigration`, `claimHostAuthority`).

Three runtime backends currently exist:

- `src/rooms/localDirectory.ts`: browser-local discovery, signaling, and room chat with `localStorage` and `BroadcastChannel`.
- `src/rooms/spacetimeDirectory.ts`: STDB-backed room directory and signaling.
- `src/rooms/httpDirectory.ts`: HTTP/SSE-backed directory and signaling for a remote edge service.

`src/rooms/directoryFactory.ts` selects the backend at startup:

- STDB when `VITE_DIRECTORY_DRIVER=spacetime` or STDB env vars are present.
- HTTP when `VITE_DIRECTORY_URL` is set.
- Local browser storage otherwise.

`requestJoinRoom` is optional because only the STDB backend currently records join requests in a server-side ledger. Local and HTTP backends still support room discovery and offer/answer/ICE signaling without that extra step.

## WebRTC host/client flow

### Host side

`src/net/webrtc.ts` contains `HostSession`.
The host:

1. advertises the room through the directory.
2. sends periodic heartbeat updates.
3. listens for `RoomSignal` events addressed to the host peer ID.
4. accepts `offer` signals, creates an RTCPeerConnection, and returns an `answer`.
5. accepts data channels opened by each client:
   - a control channel for `hello`, `welcome`, `ping`, `pong`, `quick-chat`, and session-level notices
   - an input channel for client-to-host input messages (unordered, limited retransmit)
   - a snapshot channel for host-to-client gameplay state (unordered, no retransmit)
   - a separate reliable, ordered keyframe channel
   - labels are `beat-control`, `beat-input`, `beat-snapshot`, `beat-keyframe`
6. on `hello`, validates `displayName` against the name policy, locks the accepted name for the peer, assigns a player ID, and adds the remote player to the engine.
   - if the display name is disallowed or room capacity has been reached, the host sends `notice`, sends `host-closed`, and immediately closes that peer session. See the [hosted room protocol](../contracts/hosted-room-protocol.md#3-failure--recovery-semantics).
7. on `input`, forwards the player input to `engine.submitInput()`.
8. sends reliable keyframes and broadcasts binary deltas against each client's last acknowledged tick.

Control messages are JSON-serialized and include:

- `welcome` with assigned playerId, room info, and validated game setup
- `notice` text messages
- `host-closed`
- `quick-chat` preset callouts (closed allowlist, host-stamped display name, per-peer rate-limited)
- `pong` responses to client latency checks

### Client side

`src/net/webrtc.ts` also contains `ClientSession`.
The client:

1. optionally records a join request via the directory when the backend supports it.
2. creates an RTCPeerConnection and four data channels (`beat-control`, `beat-input`, `beat-snapshot`, `beat-keyframe`).
3. sends `offer` to the host through the directory.
4. receives `answer` and ICE candidates through directory signals.
5. on open channel, sends `hello` with the display name and snapshot wire version.
6. handles `welcome` and begins rendering snapshots.
7. sends `input` messages to the host as the local player moves.
8. if no host message arrives before the first snapshot timeout window, the client disconnects and reports a connection timeout.

## Signaling and STDB

### STDB directory implementation

`src/rooms/spacetimeDirectory.ts` uses generated bindings from `src/module_bindings`.
It connects to a SpacetimeDB instance to advertise, heartbeat, and close rooms, manage join requests and room chat, drive host-migration handoffs, and relay signals over live subscriptions (`hostedRoom`, `hostedRoomPeer`, `hostedRoomSignal`, and `hostedRoomChat`). See the [control plane contract](../contracts/stdb-control-plane.md) for the full table and reducer guarantees.

Practical behavior note:

- join requests are a ledger and admission check point, but there is no manual host approval UI yet.
- in STDB mode, a new join request is rejected when the room is already at capacity.

### Hosted room schema

[`spacetimedb/src/index.ts`](../../spacetimedb/src/index.ts) defines the tables. The [control plane contract](../contracts/stdb-control-plane.md) describes what each table holds, who can read it, and the reducer guarantees.

### Signal flow

Signals travel as `RoomSignal` records (`offer`, `answer`, `ice`, with optional host `fencingToken` on answers). [`src/rooms/directory.ts`](../../src/rooms/directory.ts) owns the `RoomSignal` type.

The host and client each subscribe to signals addressed to their peer ID. In SpacetimeDB, `sendHostedRoomSignal` resolves `to_identity` from the room or peer row and a row-level security visibility filter restricts `hosted_room_signal` reads to that recipient. See the [control plane contract](../contracts/stdb-control-plane.md#2-behavioral-invariants).

### Room lifecycle

The host periodically re-advertises the room to keep it alive.
When player count reaches capacity, room status is advertised as `full` and new joins are rejected.
If the host closes the room, the directory removes it and notifies subscribers.
The private STDB `hosted_room_sweep` schedule runs every five seconds without a connected browser. After eight seconds without a heartbeat, it transitions a room with an active accepted peer to `migrating` (see below), or removes the room and cascades its peers and signals when no active peer exists. It also removes unclaimed migrating rooms after the 12-second grace window, removes orphan peers, expires pending joins after 60 seconds, and expires signals after 120 seconds. Accepted peers remain while their host's lease is live because the host owns their admission and player count.

The schedule is seeded idempotently on init, connection, and room advertisement so existing databases acquire it after a module update. The public `pruneHostedRooms` reducer remains available for refreshes. Expired rooms reject joins and signaling before the next sweep. Advertisements use the owner-checked `createHostedRoom` upsert so a host can restore a swept lease after suspension. Session shutdown suppresses further advertisements.

### Split-brain-safe host migration

`spacetimedb/src/index.ts` tracks monotonic `epoch`, `fencingToken`, `freezeTick`, and `migratingSince` columns on `hosted_room` plus candidate election telemetry (`highestAckedTick`, `meanRttMs`, `isMobile`, `batteryLevelPct`, `workerActive`) on `hosted_room_peer`:

- **Autonomous migration trigger:** When a room's host lease lapses (`> 8 s`) and at least one accepted peer has reported recent activity (`<= 12 s`), the 5-second `hosted_room_sweep` transitions the room to `status = 'migrating'` and increments `epoch` and `fencingToken` instead of deleting the room. Unclaimed migrating rooms are swept after a `12 s` grace window.
- **Voluntary mobile handoff:** `HostMigrationCoordinator` (`src/net/hostMigration.ts`) hooks `visibilitychange` (`hidden`) and `pagehide` to invoke `initiateHostMigration(roomId, finalTick)` before mobile tab suspension.
- **Leaving from Menu.** Opening the host's match menu keeps the simulation running. **Leave and pass hosting** appears when the SpacetimeDB directory reports an eligible successor. The directory records the departing peer when migration begins. On claim, it releases that seat. The successor removes the departed actor, their owned physics bodies, and any joints they owned or that were attached to them or those bodies. The successor's replay keeps recording across the handoff. A suspended host retains their actor, physics state, and reconnect reservation. **End match for everyone** requires confirmation and is also available on local and HTTP directories.
- **Deterministic peer election and atomic claim.** Candidates must be accepted peers whose most recent telemetry reports an active worker and is at most 12 seconds old. Surviving peers rank eligible candidates by `highestAckedTick` DESC → desktop over mobile → `batteryLevelPct` DESC → `meanRttMs` ASC → `joinedAt` ASC → `peerId`. Rank zero calls `claimHostAuthority(roomId, peerId, expectedEpoch)` immediately. Lower-ranked peers wait `rank * 1,500 ms`. SpacetimeDB enforces `room.epoch === expectedEpoch` transactionally so exactly one successor wins and `epoch`/`fencingToken` advance again.
- **Host-mutation fencing:** Host-only SpacetimeDB mutations require the room's current `fencingToken` alongside `hostIdentity`, preventing a former host tab sharing the same browser identity from closing or mutating its successor's room. See [host-mutation fencing](../contracts/stdb-control-plane.md#2-behavioral-invariants) for the full reducer list.
- **Wire fencing.** Every live v4 packet has a 32-byte header. Byte 3 contains the flag `1`, and bytes 24–31 carry the big-endian u64 token. Directory counters travel through JSON as safe integers or, above `2^53 − 1`, decimal strings. The coordinator compares them as bigints. Saved replays use a separate 24-byte packet header.
- **Host promotion.** Each human actor carries its owning peer ID in the authoritative snapshot. The same tick carries active melee swings, projectile direction and progress, charge-scaled cast properties, hit history, and the recent target poses needed by in-flight lag-compensated casts. The successor restores that tick before accepting reconnects. Replays omit peer IDs and migration-only combat state.

## Local directory fallback

`src/rooms/localDirectory.ts` is a browser-only implementation for quick same-origin testing.
It stores rooms and signals in `localStorage`, broadcasts rooms, signals, and moderated rate-limited room chat over `BroadcastChannel`, and prunes stale entries every second.

## Message formats

[`src/net/messages.ts`](../../src/net/messages.ts) defines the JSON control messages. The [hosted room protocol](../contracts/hosted-room-protocol.md) owns the handshake, admission, and failure rules.

Practical note:

- The host accepts optional `redundantInputs` to help repair out-of-order or dropped client input sequences.
- The `ping`/`pong` handshake also synchronizes clocks and the input send phase.
- The network snapshot payload is intentionally compact and excludes trace arrays for smaller messages.

## Practical notes

- The host is authoritative. Clients predict local input and smooth remote state for rendering.
- Hosts and clients both rely on the directory only for discovery and signaling.
- The live gameplay data channel is separate from STDB room metadata.
- STDB adds a join ledger; local and HTTP backends only need room discovery plus offer/answer/ICE delivery.
- If STDB is unavailable, `localDirectory` remains a valid same-origin test mode, and `httpDirectory` remains available for a remote edge-backed deployment.

## Affine clock sync and input pacing

`src/net/clockSync.ts` fits `T_server = a * T_client + b` from four timestamps: client send (`sentAtMs`, T1), host receive (`receivedAtMs`, T2), host send (`serverSentAtMs`, T3), and client receive (T4). Host timestamps and worker deadlines use `performance.timeOrigin + performance.now()` to bridge worker and main-thread clock origins. Client timestamps use local `performance.now()`.

RTT excludes host processing time: `(T4 - T1) - (T3 - T2)`. An RFC 3550 EWMA (`J += (|ΔRTT| - J) / 16`) tracks inter-sample jitter so the outlier filter (`minRtt + clamp(1.5 * J, 5, 40) ms`) adapts to Wi-Fi/mobile variance while still rejecting queue spikes. Midpoint samples within that window form a centered least-squares fit over at most 64 samples and 60 seconds. Drift is bounded to 1,000 ppm. Invalid samples are rejected. A long sample gap resets the fit. Each pong can carry the worker's tick, interval, and next deadline. The worker publishes its actual accumulator deadline after catch-up or discarded backlog.

`EngineClient.onTiming()` also feeds the host's phase detector. When the worker deadline shifts by more than 3 ms modulo the tick interval, the host pushes an unsolicited `timing` notice over control. The client cancels and reschedules a pending input send against the new phase immediately. A phase notice does not refresh the age of the NTP fit or permit an older worker timeline to replace a newer one. Normal tick advances do not produce control notices. Session teardown removes the timing subscription.

`ClientSession` paces sends from its bounded `PendingInputQueue` to estimate arrival ahead of a worker deadline by `clamp(8 + 2 * J, 20, 60) ms` (20 ms baseline under low jitter), using half the filtered RTT once for one-way transit. A paced send takes the newest movement state and redundant unacknowledged skill events. Canonical `PlayerInput` stays unchanged. Timers and clock state reset on reconnect or teardown. Until timing is available, or after five seconds without a fresh sample, inputs send immediately.

The target arrival window assumes approximately symmetric paths; RTT asymmetry, browser timer stalls, and host suspension can move actual arrival outside that window. `NetDiagnostics` exposes the fitted rate, offset, jitter, and sample count.

## Quantized snapshots and acknowledged baselines

`src/net/snapshotCodec.ts` owns one encoder per host peer and one decoder per client transport. `snapshotBinary.ts` encodes typed binary values and recursive object/array changes with a fixed field-name dictionary. Arena coordinates (`x`, `y`, `anchorX`, `anchorY`) map from centered arena bounds to unsigned 16-bit integers and dequantize inline during decoding so unchanged baseline entities are reused without a post-decode tree clone. Values outside the arena clamp to its bounds. Maximum in-bounds error is half a cell (`extent / 131070`). In codecs v3 and v4, `vx`/`vy` within `[-128, 127.99609375] m/s` encode as signed 16-bit fixed-point integers (`1/256 m/s` step) and unit direction/ratio fields (`aimDx`, `aimDy`, `facingDx`, `facingDy`, `ratio`) within `[-1, 1]` encode as signed 16-bit fixed-point integers (`1/32767` step), falling back to `float64` outside those ranges and suppressing sub-quantization delta noise. Mechanic and AI traces remain local.

The host prepares one immutable quantized tree per broadcast, lazily when a peer actually encodes it. All peers share that current state while retaining independent acknowledged baselines. Each encoder reuses a bounded `Uint8Array` writer, `DataView`, and `Int32Array` entity-index scratch buffer, skips unchanged object subtrees before writing headers, uses optimistic 1-byte varint counts without `copyWithin` for counts `< 128`, and fast-paths unchanged keyed entity order without building a lookup `Map`. Final packet buffers are independent copies. The repeatable encoding benchmark is `npx vitest bench --run src/net/snapshot.bench.ts`.

Both `hello` and `welcome` require snapshot wire version 4. Packet header byte 2 identifies that version. Each delta matches entities by stable ID and encodes runs of baseline indices plus changed entries. This preserves entity order and lets a head despawn reuse the surviving tail.

Every frame names its tick and baseline tick. The host references only a frame that this client completed and acknowledged, never the previous send. Both ends keep at most 64 baseline states, retaining the currently acknowledged/referenced baseline within that budget during delayed ACKs. Clients publish strictly increasing, fully reconstructed and validated snapshots. Lost, duplicate, reordered, corrupt, and incomplete packets cannot regress published state. Missing baselines request a keyframe over reliable control. The host also sends a keyframe every two seconds of simulation time and whenever its acknowledged baseline is unavailable, subject to channel backpressure and an in-flight recovery frame.

Each binary message is at most **1,000 bytes**, including the 32-byte v4 header. This leaves transport overhead headroom without guaranteeing fragmentation behavior for every path. Routine movement deltas fit a single message. Larger frames split without dropping gameplay entities. The header carries tick, baseline, total length, fragment index/count, and a frame checksum. A frame is published and acknowledged only after all fragments arrive. `beat-snapshot` remains `{ ordered: false, maxRetransmits: 0 }`, with four pending datagram frames, a one-second assembly window, and a 256 KiB maximum frame.

Keyframes use `beat-keyframe`, a reliable ordered channel separate from control and ordinary deltas. After processing welcome and creating its decoder, the client sends `snapshot-ack: -1` to enable initial keyframe delivery, preventing cross-channel ordering from delivering the keyframe before welcome. Each peer has at most one outstanding keyframe. Deltas continue against a usable acknowledged baseline while a periodic keyframe is in flight. With no usable baseline, the host waits for recovery rather than queuing full frames every snapshot interval. A keyframe may retry after five seconds only when its channel queue has drained. Its single reassembly slot allows 15 seconds and cannot be evicted by incomplete datagrams. All channels still share the peer connection's congestion and bandwidth limits.

## Bounded lag compensation

`src/engine/lagCompensation.ts` provides the 64-tick authoritative `PoseHistoryBuffer` used by `src/games/arenaClassic/simulation.ts`, recording every player's post-step position, life state, and monotonic respawn `generation`.

- `HostSession` forwards each remote peer's host-measured WebRTC ICE RTT (`RTCPeerConnection.getStats()`) to the worker via `set-player-latency`. Local host players and NPCs receive `0 ms` rewind.
- When a remote player spawns a projectile or melee attack, the worker captures a bounded rewind window `clamp(rttMs / 2 + 2 * tickIntervalMs, 0, 150) ms` in fractional simulation ticks.
- Projectile segment hits and melee arc hits reconstruct enemy poses at `tick - rewindTicks`, enforcing two safety guards:
  1. **Respawn generation continuity:** any pose whose `generation` differs from the target's active generation (or straddles a death/respawn) is rejected, preventing delayed shots from damaging freshly respawned players or interpolating across spawn teleports.
  2. **Static obstacle line-of-sight:** exact slab-method segment vs. AABB checks reject compensated hits blocked by static walls or arena bounds.

## Local input prediction

The shared snapshot smoother buffers authoritative snapshots and calls the game’s
optional client predictor. Floodgate Ferry replays up to six unacknowledged inputs
through its rider simulation and interpolates remote riders from snapshots.
Arena Classic also predicts remote collisions and relic motion, and records the
local prediction history used for replay ghosts. [Floodgate predictor](../../src/games/platformer/predictor.ts) · [Arena predictor](../../src/games/arenaClassic/predictor.ts)

The host attempts a snapshot for every worker tick. Per-peer tick guards coalesce
duplicate or older ticks, and channel backpressure skips congested sends. There is
no fixed 50 ms send gate, which previously reduced steady 30 Hz simulation updates
to roughly 15 snapshots per second. Higher tick rates increase snapshot traffic;
the existing channel queue and keyframe limits remain in effect.

In Arena Classic, `src/engine/playerMovement.ts` supplies the worker and local input replay with the same movement modes, facing, aim fallback, and strongest-slow calculation. Input sampling follows the active ruleset's tick rate. Replay skips acknowledged sequences and advances each remaining input by one tick from the authoritative anchor.

`replayPendingInputs()` expires slows by remaining ticks and applies charge presses before movement. Charge releases and automatic releases take effect after movement, matching worker order. Cooldowns prevent invalid charge starts. Optional `PlayerSnapshot.jumpHeld` preserves the held jump edge in platform mode. The canonical `PlayerInput` format is unchanged.

Once WASM is ready, local replay integrates desired velocity in the isolated Rapier world with player damping, platform gravity, and static arena colliders. Before initialization, local replay uses a numerical approximation. Free-aim self-dashes use the worker's shared bounded displacement rule, including arena and obstacle limits. Casts and charge releases displace the player before Rapier integrates the selected movement velocity. Duplicate input sequences and cooldowns prevent a dash from applying twice during replay. Aim-assisted dashes depend on authoritative target selection. Incoming knockback, dynamic collisions, tethers, combat, and resource-dependent outcomes remain authoritative. Sequence-based replay approximates host input coalescing during hitches.

Arena’s client predictor stores at most 128 predicted future tick positions before authority arrives. A sample matches only when its tick, input sequence, and observed player life agree with the arriving snapshot. Death or respawn clears future samples. Missing or mismatched samples produce no ghost and no prediction-error measurement. This keeps ordinary movement between different simulation times out of the error metric.

Predicted movement and dashes render immediately. Reconciliation adjusts a separate visual offset. Errors within two arena quantization cells (with a 1 mm minimum) add no offset. Small offsets decay exponentially at 9 per second. Above `max(0.15 m, radius / 2)`, the decay rate increases toward 24 per second. Corrections at `max(2.4 m, 5 * radius)` snap immediately. A correction offset that would place the visual player inside static geometry also clears immediately. `snapCorrections` counts those correction events, rather than large predicted movement.

[Replay recordings](replays.md) retain authoritative snapshots and client prediction diagnostics for inspecting these corrections.

## Collision-constrained remote dead reckoning

`src/games/arenaClassic/collisionPrediction.ts` owns an isolated browser Rapier world with the same arena walls, rectangular obstacles, and player radius as the authoritative worker. `SnapshotSmoother` maintains a continuous render clock steered by a clamped PI playback-rate controller (`0.98–1.02`) against a jitter-adaptive buffer target (`2.0` to `4.5` ticks based on RFC 3550 snapshot arrival jitter), avoiding backward render-time jumps when packets arrive late and using shortest-arc angular interpolation for remote `facing` and `aim` directions. During a short gap it replays a remote player's authoritative position and velocity through at most three fixed physics ticks, with a fractional final step, CCD, wall sliding, and platform gravity when configured. Each render starts from the authoritative anchor so repeated renders do not accumulate prediction twice. Beyond that horizon the predicted position freezes.

The predictor handles static arena collisions. Player-to-player collisions, dynamic bodies, abilities, and combat remain authoritative and correct on the next snapshot. Until WASM initialization completes, remote extrapolation holds the authoritative position. Replacing a smoother or leaving the session frees its Rapier world, including initialization that resolves after disposal.

## Dynamic body rendering

`BufferedObjects` retains at most 12 samples per live physics body and objective.
Dynamic positions use cubic Hermite interpolation with authoritative velocity tangents
and the actual time between the bracketing ticks, on the same jitter-adjusted timeline
as remote players. Relic objectives with a body ID copy the rendered body's position
and velocity so the objective ring and ball remain aligned. Other gameplay fields
retain their latest authoritative values.

For relics configured to reset on score, a cooldown above its expected remaining
value clears the affected interpolation history. The comparison subtracts elapsed
simulation ticks, so skipped snapshots cannot hide a renewed cooldown. Scoring a
non-resetting relic preserves its timeline. Changed body IDs also clear history.
Despawns remove history. A Hermite point inside static geometry falls back to linear
interpolation, then to a bracketing anchor if needed. During gaps beyond available
samples, dynamic bodies hold their newest authoritative anchor.

When a live local player is active in a ruleset with `relicPush` objectives,
`src/games/arenaClassic/relicRollback.ts` runs an isolated client Rapier2D world containing the
static arena, the local player body, and the dynamic relic bodies (with the
ruleset's exact mass, radius, damping, friction, and restitution). Unacknowledged
local inputs replay immediately against the relics (bounded to at most `10` ticks),
eliminating local player-ball clip latency. When an authoritative snapshot diverges
from the 64-tick predicted relic history by more than `4 cm` or `0.2 m/s`, the
predictor rolls back to the authoritative state, replays up to `10` pending ticks,
and smooths each relic's accumulated visual residual exponentially (`25 s⁻¹`, ~95%
settled in `120 ms`), snapping immediately above `2.4 m`, on static-geometry
penetration, on `bodyId` replacement, or on authoritative score resets. Spectators
without a local player continue using the delayed Hermite timeline.
