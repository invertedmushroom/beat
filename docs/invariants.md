# Repository Invariant & Load-Bearing Rationale Index
*Note for review agents: match changed files against Scope globs. Verify each relevant entry against current code before citing it as VERIFIED.*

Define a cross-cutting constraint here when no contract owns it. When a contract or guide section owns the guarantee, index its scope and enforcement and link to the owning section. See [fact ownership](README.md#fact-ownership).

## System Invariants

- **Scope (`@MODULE`):** `src/engine/**`, `src/net/**`, `src/render/**`, `src/replay/**`
  - **Invariant (`!INVARIANT`):** Shared layers reach game behavior through `src/games/registry.ts` or the active `GameModule` / `GameClientModule`. A shared-layer file imports only the shared modules at the `src/games/` root (`types`, `registry`, `presentationEvents`). Two exceptions exist. `src/engine/worker.ts` imports the game barrels to register built-in simulations. `src/engine/gameWorker.ts` and `src/net/snapshotCodec.ts` import `ARENA_CLASSIC_GAME_ID` / `ARENA_CLASSIC_VERSION` to read the unversioned Arena format.
  - **Enforcement Location:** `tools/structural/rules/no-concrete-game-imports.yml` (`npm run lint:structural`). The rule flags every `games/<name>` import outside an allowlist of the shared modules, including a game barrel (`'../games/platformer'`). When you add a shared module at the `src/games/` root, add its name to the allowlist in the rule. The rule skips `*.test.ts` and `src/engine/worker.ts`.
  - **Canonical Source:** This entry. [Adding a game](guide/game-modules.md#register-and-try-the-game) describes the two registration entry points.

- **Scope (`@MODULE`):** `src/engine/**`, `src/net/**`, `src/render/**`, `src/replay/**`
  - **Invariant (`!INVARIANT`):** Only the owning game module reads fields of `snapshot.gameState`. Shared layers pass `gameState` through opaque and call `GameFrameSampling` or `GameDescriptor.isSnapshotState()` when they need game knowledge.
  - **Enforcement Location:** `tools/structural/rules/no-game-state-fields.yml`
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/input/**`
  - **Invariant (`!INVARIANT`):** Input code is game-agnostic. `src/input/tapMove.ts` follows `GameNavWaypoint` values from `GameClientModule.planNavPath()` and knows nothing about `PlatformerLevel`. Imports from `src/games/` are limited to types in `src/games/types.ts`.
  - **Enforcement Location:** Review. No structural rule covers `src/input/**`.
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/input/**`, `src/engine/protocol.ts`, `src/net/messages.ts`
  - **Invariant (`!INVARIANT`):** `PlayerInput` is canonical and source-agnostic. A control profile maps touch, mouse, pen, and keyboard gestures into the existing fields (`moveX`, `moveY`, `aimDx`, `aimDy`, `castSlots`, `slotPresses`, `slotReleases`). A new field requires a gameplay concept that the wire must carry.
  - **Enforcement Location:** `src/net/messages.ts::isPlayerInput()` validates the shape on the host. Review covers new fields.
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/ui/preferences.ts`, `src/ui/hudLayout.ts`, `src/input/profiles.ts`, `src/input/profileRegistry.ts`
  - **Invariant (`!INVARIANT`):** Local preferences, HUD layout, and control profiles never change the rules fingerprint or the match setup hash. Rules stay authoritative for movement mode, aim mode, and tuning.
  - **Enforcement Location:** `src/ui/preferences.test.ts` ("saves and loads from storage without touching the rules fingerprint"), `src/input/profileRegistry.ts::resolveProfileBehavior()` (coerces custom behavior to the active rules)
  - **Canonical Source:** [Controls guide](guide/controls.md#design-rules).

- **Scope (`@MODULE`):** `src/app.ts`, `src/input/InputController.ts`
  - **Invariant (`!INVARIANT`):** Control behavior is data. `src/app.ts` and `src/input/InputController.ts` read `ProfileBehavior` fields and do not branch on profile ID strings. A new profile is one entry in `src/input/profileRegistry.ts` plus one layout entry in `src/input/profiles.ts`.
  - **Enforcement Location:** Review. `src/input/profileRegistry.test.ts` covers registry completeness.
  - **Canonical Source:** [Controls guide](guide/controls.md#layout-and-behavior).

- **Scope (`@MODULE`):** `src/app.ts`
  - **Invariant (`!INVARIANT`):** `src/app.ts` reaches the Arena Workbench only through `src/ui/workbench/WorkbenchFeature.ts` and the shared formatters in `src/ui/workbench/inspector.ts`.
  - **Enforcement Location:** `tools/structural/rules/no-workbench-internals-in-app.yml`
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/**`
  - **Invariant (`!INVARIANT`):** Code creates a room directory only through `src/rooms/directoryFactory.ts::createRoomDirectory()`.
  - **Enforcement Location:** `tools/structural/rules/no-direct-room-directory-adapters.yml` (warning severity)
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/**`
  - **Invariant (`!INVARIANT`):** Only three boundary modules read `import.meta.env`: `src/pwa.ts`, `src/rooms/directoryFactory.ts`, `src/net/rtcConfig.ts`. Other modules receive derived configuration through function parameters.
  - **Enforcement Location:** `tools/structural/rules/no-scattered-vite-env-access.yml` (warning severity)
  - **Canonical Source:** This entry.

- **Scope (`@MODULE`):** `src/games/platformer/levels.ts`, `src/games/platformer/descriptor.ts`, `tiled/levels/*.tmj`
  - **Invariant (`!INVARIANT`):** Every stage of one platformer version fits inside `campaignBounds`, and `resolveWorldBounds()` returns that one range for the whole match. Level IDs are distinct. A shipped level ID resolves to the same layout for its game version.
  - **Enforcement Location:** `src/games/platformer/levels.ts` (module-load checks, `registerPlatformerLevel()`)
  - **Canonical Source:** [Adding a game](guide/game-modules.md#register-and-try-the-game).
  - **Rationale / Evidence:** The snapshot codec and `.beat` archives quantize positions against the range. A changed range decodes live snapshots and archived frames to wrong positions. Bump the game version and keep the old descriptor registered instead.

- **Scope (`@MODULE`):** `src/games/platformer/navGraph.ts`, `src/games/platformer/airTap.ts`, `src/games/platformer/tapSurface.ts`, `src/games/platformer/state.ts`
  - **Invariant (`!INVARIANT`):** Navigation routes are transient. The planner recomputes a route from position, goal, and switch state. `PlatformerState` and the snapshot codec carry no route fields.
  - **Enforcement Location:** Review. `src/games/platformer/state.ts::isPlatformerState()` and `isPlatformerFrame()` define the accepted state and frame shape.
  - **Canonical Source:** This entry.
  - **Rationale / Evidence:** A successor host and a replay seek restore from one snapshot. Route state on the wire would have to survive both.

- **Scope (`@MODULE`):** `src/net/webrtc.ts`, `src/rooms/directory.ts`, `src/net/messages.ts`
  - **Invariant (`!INVARIANT`):** [Setup identity before decoding](contracts/hosted-room-protocol.md#2-behavioral-invariants).
  - **Enforcement Location:** `src/net/webrtc.ts::matchesAdvertisement()`, `src/rooms/directory.ts::sameRoomSetup()`, `src/net/messages.ts::decodeHostMessage()`
  - **Canonical Source:** [Hosted room protocol](contracts/hosted-room-protocol.md).

- **Scope (`@MODULE`):** `spacetimedb/src/index.ts`, `src/rooms/spacetimeDirectory.ts`, `src/net/hostMigration.ts`, `src/net/snapshotCodec.ts`
  - **Invariant (`!INVARIANT`):** [Host-mutation fencing and single-winner host claim](contracts/stdb-control-plane.md#2-behavioral-invariants).
  - **Enforcement Location:** `spacetimedb/src/index.ts::requireOwnedRoomWithToken()`, `spacetimedb/src/index.ts::claimHostAuthority`
  - **Canonical Source:** [SpacetimeDB control plane](contracts/stdb-control-plane.md). [Networking guide](guide/networking.md#split-brain-safe-host-migration) explains election and wire fencing.

- **Scope (`@MODULE`):** `src/net/snapshotCodec.ts`, `src/net/snapshotBinary.ts`, `src/net/webrtc.ts`
  - **Invariant (`!INVARIANT`):** [Acknowledged baselines and monotonic publication](guide/networking.md#quantized-snapshots-and-acknowledged-baselines). The host encodes a delta only against a frame that the client completed and acknowledged. A client publishes strictly increasing, fully reconstructed snapshots.
  - **Enforcement Location:** `src/net/snapshotCodec.ts` (`SnapshotEncoder`, `SnapshotDecoder`), `src/net/transport.test.ts` ("quantized acknowledged snapshot transport")
  - **Canonical Source:** [Networking guide](guide/networking.md#quantized-snapshots-and-acknowledged-baselines).

## Load-Bearing Rationale (Rejected Simplifications)

- **Condition:** `ClientSession` handles `welcome` in `src/net/webrtc.ts`.
  - **Forbidden Change:** Do not let the host send the first keyframe before the client sends `snapshot-ack` with tick `-1`. Do not move that acknowledgement ahead of `matchesAdvertisement()` and the `SnapshotDecoder` construction.
  - **Failure Consequence:** `beat-keyframe` and `beat-control` are separate channels with no cross-channel ordering. A keyframe can arrive before `welcome`, when no decoder exists and the setup is unverified.
  - **Source:** [Networking guide](guide/networking.md#quantized-snapshots-and-acknowledged-baselines), `src/net/webrtc.ts::sendSnapshotAck()`

- **Condition:** `HostSession.broadcastSnapshot()` in `src/net/webrtc.ts` sends on every worker tick.
  - **Forbidden Change:** Do not add a fixed time gate to snapshot sends.
  - **Failure Consequence:** A 50 ms gate reduced a steady 30 Hz simulation to about 15 snapshots per second. Per-peer tick guards and channel backpressure already bound traffic.
  - **Source:** [Networking guide](guide/networking.md#local-input-prediction)

- **Condition:** Platformer restores a checkpoint in `src/games/platformer/physics.ts`.
  - **Forbidden Change:** Do not remove the `syncQueries()` call that runs a zero-duration physics step after restore.
  - **Failure Consequence:** The character controller cannot see restored colliders until the next step. A rider passes through a lowered press on the first restored tick after a host transfer.
  - **Source:** [Adding a game](guide/game-modules.md#implement-a-simulation-that-can-resume), `src/games/platformer/platformer.test.ts`

- **Condition:** `followPlannedPlatformWaypoints()` in `src/input/tapMove.ts` decides that an airborne rider reached an upward jump waypoint.
  - **Forbidden Change:** Do not unify the airborne below-waypoint tolerance (`-0.02`) with the grounded tolerance (`0.35`).
  - **Failure Consequence:** The follower marks an upward `jump` or `doubleJump` waypoint as reached while the rider is airborne below the shelf and advances the route. A stray jump fires on landing, and a multi-tier climb skips an intermediate shelf before air jumps reset.
  - **Source:** Commits `095b05d`, `b5fc8f2`. `src/games/platformer/navAudit.test.ts`

- **Condition:** `hostedRoomSweep` binds its scheduled reducer in `spacetimedb/src/index.ts`.
  - **Forbidden Change:** Do not replace the `ScheduledFunction` cast with a direct reference to `sweepHostedRooms`.
  - **Failure Consequence:** The table, schema, and reducer types form an inference cycle and the module fails to type-check.
  - **Source:** Comment above `ScheduledFunction` in `spacetimedb/src/index.ts`

## Operational Symptom-Cause-Fix Matrix

| Scope / Subsystem | Observable Symptom | Root Cause | Fix / Verification |
| :--- | :--- | :--- | :--- |
| `spacetimedb/`, `.github/workflows/pages.yml` | The lobby is empty while a host simulation runs | The deployed client expects a different `hosted_room` row layout than the published module | Publish the matching module (`npm run stdb:publish:maincloud`) before deploying the Pages client |
| `src/rooms/directoryFactory.ts` | A second device cannot see a hosted room | The default directory uses `localStorage` and `BroadcastChannel` and connects tabs of one browser only | Set `VITE_DIRECTORY_DRIVER=spacetime` and the `VITE_STDB_*` variables in `.env.local` |
| `src/pwa.ts`, `src/pwa/sw.ts` | No offline worker registers during `npm run dev` | The dev server does not register the service worker | Use `npm run preview` or `npm run preview:https` |
| `src/pwa.ts`, `src/pwa/wakeLock.ts` | A phone on the LAN gets no install prompt, worker, or wake lock | A LAN address over HTTP is not a secure context | Follow [HTTPS on a same-Wi-Fi phone](guide/pwa.md#https-on-a-same-wi-fi-phone) |
| `src/pwa.ts` | **Apply update** is refused | Another Beat window or tab is open under the same scope | Close the other windows and retry |
| `src/net/rtcConfig.ts` | Peers on cellular or guest Wi-Fi never connect | No TURN relay is configured, or **Hide IP via TURN relay** is on without one | Configure `VITE_ICE_SERVERS_URL` or the `VITE_TURN_*` variables |
