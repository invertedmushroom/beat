# Architecture Reference

This document describes Beat **as implemented today**. Proposals live in [`plan/`](plan/README.md). Deferred scope lives in [`deferred.md`](deferred.md).

This map owns implemented structure and state ownership. Guarantees live in [`contracts/`](contracts/README.md) and [`invariants.md`](invariants.md). Feature detail lives in [`guide/`](guide/). See [fact ownership](README.md#fact-ownership).

Keep this file a map. When a section outgrows a screenful, move the detail to a contract or a guide page and leave a one-line pointer. Link to the source for schemas, message types, and enumerations.

## 1. System Overview & Data Flow

Beat is a browser PWA for multiplayer physics games. One browser hosts each match and runs the Rapier2D simulation in a Web Worker. Other browsers send inputs and receive snapshots over WebRTC. A room directory carries discovery, signaling, and chat. The directory never carries gameplay.

```text
keyboard / touch / pointer
        |
  InputController + ProfileBehavior overrides  =>  PlayerInput
        |                                              |
        | solo, lab, host                              | client: beat-input
        v                                              v
  EngineClient ==EngineCommand==> gameWorker  <== HostSession -> EngineClient.submitInput
                                 (Rapier world + GameSimulation + seeded RNG)
                                      |
                                      | EngineSnapshot per tick
        +-----------------------------+------------------------------+
        v                             v                              v
  LocalSnapshotInterpolator     ReplayRecorder               per-peer SnapshotEncoder
        |                             |                              |
        |                        .beat archive          beat-snapshot / beat-keyframe
        |                             |                              v
        |                        ReplayPlayer        SnapshotDecoder -> SnapshotSmoother
        |                             |                    + ClientPredictor (per game)
        v                             v                              v
                  CanvasRenderer -> GameClientModule.render()

  RoomDirectory (local | http | spacetime): RoomInfo, join ledger, offer / answer / ICE, chat
```

`BeatApp` (`src/app.ts`, `type Mode`) runs one mode at a time:

| Mode | Simulation | Network | Entry condition |
| :--- | :--- | :--- | :--- |
| `idle` | none | directory subscription | Lobby. Launch, join, and replay start only from `idle`. |
| `solo` | local worker | none | Any game. Arena Classic spawns `ruleset.npcs.sessionSpawns`. |
| `lab` | local worker | none | Arena Classic only. Spawns `ruleset.npcs.labSpawns`. |
| `host` | local worker | `HostSession` + room advertisement | Display and room names pass the name policy. |
| `client` | none. The game's `ClientPredictor` runs locally. | `ClientSession` | Setup identity matches the selected room. |
| `replay` | none | none | A retained or imported clip. `ReplayPlayer` drives the renderer. |

Registered games (`src/games/registry.ts`): `platformer` v2 (Floodgate Ferry), `platformer` v1 (`singleCrossing`, the original single crossing), and Arena Classic. The lobby lists the latest version of each game. Joins and replay imports select the recorded version.

## 2. Execution Flows

Operators: `->` synchronous step, `=>` async emission or message, `::` state write, `|` branch, `&` parallel, `[..]` guard.

```text
@FLOW [Launch]: BeatApp.launchSelectedGame(mode) [mode === 'idle' && !pwa.applyingUpdate] -> readMatchSetup() [GameDescriptor.validateConfig] -> createGameClientModule(setup) -> EngineClient.init(setup) & hashGameSetup(setup) -> addLocalParticipants() -> hostRoom() | engine.onSnapshot => consumeSnapshot

@FLOW [WorkerTick]: schedule() [now >= nextTick, at most 5 steps, !paused] -> simulation.beforePhysics?() -> world.step(queue) -> simulation.step(drainRapierEvents()) -> tick++ => snapshot {tick, gameId, rngState} => timing {tick, intervalMs, nextTickAtMs}

@FLOW [Join]: BeatApp.joinRoom(room) -> directory.requestJoinRoom?() -> ClientSession offer => directory signal => HostSession answer -> hello [wire version, name policy, capacity] => welcome -> decodeHostMessage() [readMatchSetup] -> matchesAdvertisement() [gameId, gameVersion, contentHash] -> new SnapshotDecoder -> snapshot-ack(-1) => keyframe on beat-keyframe | mismatch => disconnect

@FLOW [ClientInput]: InputController sample -> BeatApp.applyProfileOverrides() -> PendingInputQueue -> paced send on beat-input {input, redundantInputs} => HostSession -> EngineClient.submitInput() => worker 'input' -> GameSimulation.submitInput()

@FLOW [SnapshotOut]: worker snapshot => HostSession.broadcastSnapshot() -> per-peer SnapshotEncoder [delta against acknowledged baseline | keyframe] => beat-snapshot | beat-keyframe -> SnapshotDecoder [checksum, fencing token, complete frame, increasing tick] => snapshot-ack(tick) & SnapshotSmoother -> ClientPredictor -> render

@FLOW [HostMigration]: host hidden or pagehide -> initiateHostMigration | host lease lapses -> hosted_room_sweep :: hosted_room {status: 'migrating', epoch + 1, fencingToken + 1} => peers rankSuccessorCandidates() -> claimHostAuthority(expectedEpoch) [room.epoch === expectedEpoch] :: {epoch + 1, fencingToken + 1} -> winner calls EngineClient.restoreCheckpoint() with the last authoritative snapshot -> GameModule.restoreCheckpoint() -> advertise and accept reconnects | loser waits for the new host

@FLOW [ReplayRecord]: published snapshot -> ReplayRecorder (own encoder) :: retained clip -> serializeReplay() => .beat file
@FLOW [ReplayPlay]: parseReplay() [full-file validation] -> ReplayPlayer seek [nearest checkpoint] -> interpolateSnapshots() -> CanvasRenderer. No engine and no network session start.

@FLOW [TapMove]: PointerWorldAdapter tap -> requestTapMove() -> GameClientModule.planNavPath() [tapSurface -> navGraph A* | airTap] or prepareLandingWalk() [retap on the landing shelf] -> applyTapMove() follows the jump and resolves any pending walk at touchdown => PlayerInput | rejected route => red cross at the tap

@FLOW [PwaUpdate]: new release precached => waiting worker -> player selects Apply update [mode === 'idle'] -> worker checks windows under its scope [exactly one] -> activate => initiating page reloads | other window open => refuse and restore controls
```

Constraints on these flows: [`invariants.md`](invariants.md). Timing values, limits, and recovery rules: [networking guide](guide/networking.md), [replays guide](guide/replays.md), [PWA guide](guide/pwa.md).

## 3. Module & Seam Map

| Module / Path | Responsibility | Interface (External Seam) | Dependencies / Adapters |
| :--- | :--- | :--- | :--- |
| `src/main.ts`, `src/app.ts` | Composition root. `BeatApp` owns menu state, mode transitions, engine lifecycle, room flow, and input wiring. | `BeatApp.start()` | All modules below. Reaches the Workbench only through `WorkbenchFeature`. |
| `src/games/types.ts`, `src/games/registry.ts` | Game-module contract and versioned registry. | `GameDescriptor`, `GameModule`, `GameSimulation`, `GameClientModule`, `GameFrameSampling`, `ClientPredictor`. `registerGame()`, `readMatchSetup()`, `resolveGameSetup()`, `createGameClientModule()`, `hashGameSetup()`, `resolveSetupWorldBounds()`, `resolveSetupTickRate()`, `isGameSnapshotState()` | [Adding a game](guide/game-modules.md) |
| `src/games/arenaClassic/` | Arena Classic: combat simulation, objectives, input and collision prediction, relic rollback, rendering, frame sampling. | `arenaClassicModule`, `arenaClassicDescriptor`, `createArenaClassicClientModule` | `src/engine/rulesValidation.ts`, `playerMovement.ts`, `lagCompensation.ts`, `contextSteering.ts`. [Arena simulation](guide/arena-simulation.md) |
| `src/games/platformer/` | Floodgate Ferry: rider kinematics, physics, levels, switches, crates, NPCs (`walker`, `drone`, `climber`), boss, encounters, navigation graph, tap planning, predictor, rendering. | `platformerModule`, `singleCrossingModule`, `platformer`, `singleCrossing`, `createPlatformerClient` | Stage roster in `levels.ts`. Stage data in `tiled/levels/*.tmj`, loaded by the Vite plugin in `tools/tiledModules.ts`. The client loads SVGs from `tiled/art/` through `render/artwork.ts`. [Stage and artwork authoring](../tiled/README.md) |
| `src/engine/gameWorker.ts`, `worker.ts`, `EngineClient.ts`, `protocol.ts` | Worker host: match clock, Rapier world, seeded RNG, checkpoint export and restore. `EngineClient` is the main-thread proxy. | `installGameWorker()`, `EngineClient`, `EngineCommand`, `EngineEvent`, `EngineSnapshot`, `EngineCheckpoint`, `PlayerInput` | `rapier.ts` (WASM init), `prng.ts`, `rapierEvents.ts` |
| `src/engine/` (rules and movement) | Arena rule schema, defaults, and hashing. Shared movement and steering. | `validateRuleset()`, `hashRuleset()`, `nextPlayerMovement()`, `PoseHistoryBuffer`, `contextSteering.ts` | [Rule semantics](guide/rules-implementation.md) |
| `src/net/webrtc.ts` | `HostSession` and `ClientSession`: four data channels, admission, heartbeat, reconnect, RTT reporting. | `HostSession`, `ClientSession` | `RoomDirectory`, `EngineClient`. [Hosted room protocol](contracts/hosted-room-protocol.md) |
| `src/net/messages.ts` | JSON control messages and their validators. | `ClientToHostMessage`, `HostToClientMessage`, `decodeClientMessage()`, `decodeHostMessage()` | `readMatchSetup()` |
| `src/net/snapshotCodec.ts`, `snapshotBinary.ts`, `compactSnapshot.ts`, `snapshotHistory.ts` | Quantized binary snapshots, acknowledged baselines, fragmentation, atomic reassembly, fencing header. | `SnapshotEncoder`, `SnapshotDecoder`, `SNAPSHOT_WIRE_VERSION` | World bounds from the registry |
| `src/net/clockSync.ts`, `pendingInputs.ts` | Affine host-clock estimate and paced input sends. | `AffineClockSync`, `PendingInputQueue` | Control-channel `ping` / `pong` / `timing` |
| `src/net/snapshotSmoothing.ts`, `bufferedObjects.ts` | Client render timeline: jitter buffer, playback-rate control, object interpolation, predictor calls. | `SnapshotSmoother`, `BufferedObjects` | `ClientPredictor` |
| `src/net/hostMigration.ts`, `promotionRoster.ts` | Successor ranking, claim backoff, telemetry, roster rebuild on promotion. | `HostMigrationCoordinator`, `rankSuccessorCandidates()`, `promotionRoster()` | `RoomDirectory` |
| `src/net/rtcConfig.ts` | ICE and TURN configuration. An env boundary module. | `hasTurnServer()`, `describeRtcConfig()` | `turn-worker/` |
| `src/rooms/` | Room discovery, join ledger, signaling, and chat behind one interface. | `RoomDirectory`, `RoomInfo`, `RoomSignal`, `createRoomDirectory()`, `isRoomInfo()`, `sameRoomSetup()` | Adapters: `localDirectory.ts`, `httpDirectory.ts`, `spacetimeDirectory.ts` |
| `spacetimedb/src/index.ts` | SpacetimeDB module: room, peer, signal, and chat tables, reducers, visibility filters, sweep schedule. | Generated bindings in `src/module_bindings/` (`npm run stdb:generate`) | `spacetimedb/src/textModeration.ts`. [Control plane contract](contracts/stdb-control-plane.md) |
| `turn-worker/` | Cloudflare Worker that mints short-lived TURN credentials. | `GET /` returns `RTCIceServer[]` for `VITE_ICE_SERVERS_URL` | [Worker README](../turn-worker/README.md) |
| `src/input/` | Input sampling, capability detection, control profiles, canvas pointer gestures, tap navigation follower. | `InputController`, `detectCapabilities()`, `ModalityTracker`, `getProfileBehavior()`, `resolveProfileBehavior()`, `adaptProfileToRules()`, `PointerWorldAdapter`, `setTapMoveTarget()`, `applyTapMove()`, `installTapFirePointerGesture()` | Types from `src/games/types.ts` only. [Controls guide](guide/controls.md) |
| `src/render/` | Canvas drawing, camera, local frame interpolation, feedback cues, speech bubbles. | `CanvasRenderer`, `LocalSnapshotInterpolator`, `interpolateSnapshots()` | `GameClientModule` |
| `src/replay/`, `src/ui/ReplayFeature.ts` | Recording, retention, `.beat` import and export, seeking, playback controls. | `ReplayRecorder`, `ReplayPlayer`, `serializeReplay()`, `parseReplay()`, `ReplayFeature` | Snapshot codec. [Replays guide](guide/replays.md) |
| `src/ui/workbench/` | Arena Classic rule editing: kits, experiments, draft validation, per-tab panels. | `WorkbenchFeature`, `inspector.ts` formatters | `validateRuleset()`. [Workbench guide](guide/workbench.md) |
| `src/ui/chat/` | Room chat: moderated free text through the directory, quick-chat presets over the control channel. | `ChatFeature`, `QUICK_CHAT_PRESETS` | `RoomDirectory`, `HostSession`, `ClientSession` |
| `src/ui/preferences.ts`, `hudLayout.ts`, `hudCustomizer.ts`, `settingsView.ts` | Device-local preferences, HUD layout model, Controls & HUD drawer. | `parseUiPreferences()`, `UI_PREFERENCES_V2_KEY` | `localStorage` |
| `src/pwa.ts`, `src/pwa/sw.ts`, `src/pwa/wakeLock.ts` | Install prompt, worker registration, update flow, release caches, screen wake lock. | `PwaSession`, `WakeLockSession` | `vite-plugin-pwa` precache inventory |
| `src/assets/`, `src/audio/soundEngine.ts`, `src/utils/` | Sprite atlases, cached static artwork, sound, hashing, IDs, stable JSON. | `SpriteAtlas`, `CanvasArtwork`, `sha256Hex()`, `stableJson()` | — |

## 4. Authority & State Boundaries

**Single writer**

- **Simulation state:** The worker (`src/engine/gameWorker.ts`) of the hosting browser. The main thread sends `EngineCommand` messages and reads snapshots. In `solo` and `lab` the local worker is the authority.
- **Input stream:** Each peer owns only its own `PlayerInput` sequence.
- **Room row:** The host identity owns its `hosted_room` row. Host-only reducers require the current fencing token. See the [control plane contract](contracts/stdb-control-plane.md).
- **Match identity:** `{ gameId, version, config }` after `GameDescriptor.validateConfig()`. `hashGameSetup()` produces `contentHash`.
- **Arena draft rules:** `WorkbenchDraft` (`src/ui/workbench/draftPipeline.ts`) owns the single accepted `Ruleset`.
- **Local preferences:** `src/ui/preferences.ts` owns `localStorage` key `beat.uiPreferences.v2`. Preferences never enter the setup hash.
- **Recording:** `ReplayFeature` owns one live recording and one retained clip. `ReplayRecorder` owns an encoder separate from the transport encoders.
- **Release caches:** `src/pwa/sw.ts` owns caches under its registration scope.
- **Navigation routes:** Runtime caches inside the planner and the tap follower. Routes never enter `PlatformerState`.

**Trust and validation boundaries**

| Untrusted input | Parser that produces typed values |
| :--- | :--- |
| Control channel JSON | `src/net/messages.ts::decodeClientMessage()`, `decodeHostMessage()` |
| Snapshot packets | `src/net/snapshotCodec.ts::SnapshotDecoder`, then `src/games/registry.ts::isGameSnapshotState()` |
| Room advertisements | `src/rooms/directory.ts::isRoomInfo()` |
| Match setup from wire, file, or lobby | `src/games/registry.ts::resolveGameSetup()` |
| Arena rules JSON | `src/engine/rulesValidation.ts::validateRuleset()` |
| Platformer stage data | `src/games/platformer/levelSchema.ts::validatePlatformerLevel()` |
| `.beat` files | `src/replay/archive.ts::parseReplay()` |
| Stored preferences | `src/ui/preferences.ts::parseUiPreferences()` |
| Reducer arguments | `spacetimedb/src/index.ts` (identity ownership, fencing token, `textModeration.ts`) |
| Build environment | `src/pwa.ts`, `src/rooms/directoryFactory.ts`, `src/net/rtcConfig.ts` |

## 5. Verification Commands

```powershell
# Fast checks
npm run lint
npm run lint:structural      # ast-grep boundary rules
npm run lint:docs            # markdown links and anchors
npm run build                # tsc --noEmit, then vite build

# Task checks
npm test                     # vitest run
npx vitest run src/path/file.test.ts
npm run test:structural      # ast-grep rule tests

# Browser gates
npm run test:e2e             # Playwright
npm run test:pwa             # two production releases: offline use and updates

# SpacetimeDB module
npm run stdb:build
npm run stdb:generate        # regenerate src/module_bindings/ after a schema change
```

## 6. Agent Infrastructure

| Path | Responsibility |
| :--- | :--- |
| [`AGENTS.md`](../AGENTS.md) | Canonical sources, skill trigger table, guardrails. |
| `.agents/skills/<name>/SKILL.md` | Skill entrypoints and supporting files. |
| `sgconfig.yml`, `tools/structural/rules/`, `tools/structural/tests/` | Structural rules and their test cases. Pair each rule with a test. |
| [`scripts/check-markdown-links.mjs`](../scripts/check-markdown-links.mjs) | Link, path, and heading-anchor check for all Markdown files. |
