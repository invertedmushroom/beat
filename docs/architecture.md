# Beat Architecture

## High-level flow

- `index.html` loads `src/main.ts`.
- `src/main.ts` constructs the app and mounts the UI.
- `src/app.ts` is the main application controller: it manages menu state, room modes, engine startup, and networking.
- `src/games/registry.ts` resolves versioned game descriptors and client modules. `src/games/arenaClassic/` and `src/games/platformer/` own simulation, validation, rendering and built-in content for their games.
- `src/engine/worker.ts` registers the built-in simulations. `src/engine/gameWorker.ts` runs the selected game in a Web Worker.
- `src/net/webrtc.ts` manages host/client WebRTC sessions and snapshot/input messaging.
- `src/rooms/spacetimeDirectory.ts`, `src/rooms/httpDirectory.ts`, and `src/rooms/localDirectory.ts` provide room discovery and signaling backends.
- `src/ui/workbench/` owns Arena Classic rule editing (`WorkbenchFeature.ts` for DOM control, `draftPipeline.ts` for the authoritative draft and validation pipeline, `panelSync.ts` for per-tab synchronization). `src/ui/chat/ChatFeature.ts` owns room-scoped chat UI (SpacetimeDB / local-directory moderated free-text + WebRTC control-channel quick-chat presets). `src/ui/settingsView.ts` exposes device-local preferences for every game.

## PWA delivery and device session

- `src/pwa.ts` owns install prompts, production worker registration, update checks,
  confirmation/reload, device status and disposal. `BeatApp` supplies the active-mode
  update guard and fences start/join/replay entrypoints while an update is applying.
- `src/pwa/wakeLock.ts` owns opted-in screen wake intent, one pending request and one
  sentinel. Visibility, cancellation, system release and disposal are separate transitions.
- `src/pwa/sw.ts` receives Vite's complete precache inventory. Release caches are scoped
  to the registration, with current/previous retention. There is no runtime API caching
  or non-document HTML fallback. Installation failure preserves the active release.
- Waiting-worker activation requires one window under its scope; other tabs block it.
  Only the initiating idle page reloads after explicit confirmation. Other controller
  changes do not reload pages. Existing unsaved recordings/rules remain memory-owned.
- `npm run test:pwa` checks production offline use and actual two-release updates under
  a deployment prefix. See [pwa.md](pwa.md) for the delivery contract and phone HTTPS setup.

## Main app modes

`src/app.ts` supports six runtime modes:

- `idle`: initial lobby state.
- `solo`: single-player session using the selected game setup.
- `lab`: local authoring/test harness using `labSpawns`.
- `host`: multiplayer host with room advertising and peer connections.
- `client`: joined player connected to a host over WebRTC.
- `replay`: visual playback of a retained or imported snapshot recording.

### Mode behavior

- Solo and Host use the selected descriptor’s `validateConfig()` through `readMatchSetup()`. Arena Classic reads its Workbench draft. Other games use `createDefaultConfig()` or expose a `setupPicker` with labeled built-in configs. The lobby retains each selection while players switch games. Joining a room or opening a replay uses the setup from that session.
- In Arena Classic, Solo uses `ruleset.npcs.sessionSpawns` to populate session actors.
- Floodgate Ferry starts at the built-in level selected by `config.levelId` (7-stage progression: `floodgate` -> `bellows` -> `pressworks` -> `vault` -> `caverns` -> `gatekeeper` -> `powderworks`). In v2, either rider can bring the party to the next stage. Simulation, prediction and the camera resolve the active stage from `gameState.levelId` on each restore or seek. Switch ticks reconstruct doors (including multi-switch, pressure, timed, and toggle switches) and ferry movement. Checkpoints, rider motion (including air-jump, wall-slide/wall-jump, drop-through, crate/NPC/anchor tether state, and temporary `swift`/`feather` pickup timers), dynamic crate & exploding-barrel poses (including `respawnTicks` and trigger-driven `respawnWhen` refills), broken cracked-wall state, Context-Steering + Link-Graph A* NPC poses/bolts, the three-phase `The Gatekeeper` boss state, pickup respawn ticks, press positions and press velocities carry over on host transfer. Sprite clips use their recorded start ticks. The crossing clock follows the simulation tick until the final beacon and then displays the recorded finish time, including after a replay seek. [Platformer module](../src/games/platformer/index.ts)
- Platformer v2 uses one coordinate range for every stage in a match. Keep that range fixed for the game version because live snapshots and archived frames use it to encode positions. The v1 descriptor preserves the original single crossing. [Platformer descriptors](../src/games/platformer/descriptor.ts)
- Platformer tap navigation uses the same destination node for static surface routes and the live-launch fallback. A tap in open air beyond the rider's ledge can also select a temporary `jumpToAir` waypoint. The planner checks a run-up and one ground jump against the rider's movement parameters and level geometry. The input controller steers through the tapped point on descent. Climbers resolve chase targets from actor positions. [Tap surface selection](../src/games/platformer/tapSurface.ts) · [Air tap planner](../src/games/platformer/airTap.ts) · [Navigation graph](../src/games/platformer/navGraph.ts)
- `Lab` uses `ruleset.npcs.labSpawns`, shows lab control UI, and can spawn additional NPC archetypes.
- `Host` creates a `RoomInfo` advertisement and starts a `HostSession` for direct peer signaling.
- `Client` validates the welcome setup through the game registry and hashes the result. The selected room advertisement and welcome header must both match its game ID, version and content hash before the client creates a snapshot decoder. Reconnects retain the originally selected room identity.
- **Menu** keeps the current session open. Clients can leave their room, solo players can return to the lobby, and Lab and replay offer a return to the Workbench or replay controls in the lobby. A host can pass hosting to an eligible player or explicitly end the match for everyone.

## Arena Classic rules pipeline

1. User selects a match kit or edits rules through `WorkbenchFeature` and Advanced JSON.
2. `WorkbenchDraft` (`src/ui/workbench/draftPipeline.ts`) owns the single accepted `Ruleset`, validates structured edits and `parseWorkbenchDocumentJson()` through `validateRuleset()`, and tracks invalid JSON drafts separately.
3. Validated rules update diagnostics, `#rules-json`, and the per-tab panels (`src/ui/workbench/panelSync.ts`); `BeatApp` queries `workbench.readSetupForLaunch()` directly without re-parsing valid JSON.
4. Starting `Solo`, `Lab`, or `Host` works only with a validated ruleset (an invalid JSON draft blocks launch and focuses `#rules-json`).
5. The Arena host advertises the rules fingerprint and map bundle ID alongside the game ID, game version and hash of the full setup.

### Library and current configuration

`src/ui/workbench/kits.ts` owns the authored catalog and `compileKit(selection)`.
The compiler rebuilds a complete `Ruleset` from either a match kit or an experiment
preset, combining movement chassis (`twinStick`, `tank`, `orthogonal`, `platform`),
four ability IDs, mutators, an optional bouncy relic, and optional mechanic addons
(`combos`, `bleed-dot`, `execute`). It validates the result through the existing rules
validator and applies each mutator once to fresh catalog values. Match kits start
without combo triggers or resources unless explicitly toggled on; experiment presets
retain their baseline mechanics and allow the same movement, ability, mutator, and
bouncy relic overrides.

`src/ui/workbench/kitsView.ts` owns the card markup, control translation, and UI
synchronization. `WorkbenchDraft` retains the selection with its compiled rules fingerprint
and commits changes through `commitRules()`. When accepted rules differ
from that fingerprint, `WorkbenchDraft` detaches the selection and preserves the custom rules.
Typing JSON detaches the selection immediately, including invalid drafts. Selecting
a new match or complete experiment card explicitly replaces the draft; selecting an
addon experiment card (`bleed-dot`, `execute`) composes onto the active kit or clones
and extends custom rules. Kit selections are session state; exports and hosted peers
receive ordinary compiled rules without kit metadata.

Library is the initial workbench tab and the lobby's single configuration entrypoint.
Matches contains complete match kits. Experiments contains complete arena/mechanic
presets. The separate Add mechanics section contains composable mechanic packages.
`experiments.ts` owns those builders and the
toggleable mechanic packages (`MECHANIC_PRESETS`: Combo Mechanics, Bleed Over Time,
Low HP Execute) exposed both in the Library and in the Mechanics tab.

`configurationView.ts` derives the current arena, movement summary, and four ability
cards from accepted rules. Custom edits detach recipe controls but keep these cards
available for inspection and editing. The lobby derives its summary from the same rules.
When JSON is invalid, both views identify the displayed configuration as the last valid
one. Starting play routes the user to the invalid draft instead of starting a worker.

`movementView.ts` owns the single movement-package picker in the Player tab, beside
the detailed movement fields. Attached recipes recompile through `compileKit()`.
Custom rules use `withMovementPackage()`, which changes only movement tuning and aim.

The Abilities tab inspects one selected ability at a time (`#workbench-ability-select`).
`abilityView.ts` derives its schematic, timings, effect nodes, and potential trigger
links from accepted rules. It holds no separate graph state. Effect links reach the
existing field editor. Trigger links select the existing Mechanics editor. The Lab
action starts the current loadout without equipping the inspected ability. The Library
retains ownership of the four loadout pickers. The Mechanics tab provides 1-click mechanic package
toggles alongside trigger add/remove controls (`#workbench-add-trigger`,
`#workbench-remove-trigger`), hiding the trigger detail editor when a ruleset has no
triggers. Library and Mechanics package controls use the same renderer and toggle
operation. Invalid JSON disables package changes until the draft is repaired or replaced.

Structured input commits skip unchanged values, so a subsequent blur/change event does
not rebuild the next focused field. Existing delegated workbench listeners own library
and editor actions.

Library play buttons use the existing Solo and Host entrypoints. The Bouncy Relic option
is available on any Relic Push ruleset and changes only relic body tuning. Players
can push the ball through Rapier body contacts or strike dynamic physics bodies with
projectile and melee abilities (impulse scaled by damage, knockback force, and charge),
while existing objective logic owns goals, scoring, and resets. Player movement and
network formats are unchanged.

## Networking

### Directories

- `src/rooms/localDirectory.ts` is the browser-local directory and signaling transport using `localStorage`, `BroadcastChannel`, and periodic pruning.
- `src/rooms/httpDirectory.ts` is the HTTP/SSE-backed directory and signaling transport for remote edge deployments.
- `src/rooms/spacetimeDirectory.ts` connects to SpacetimeDB and uses generated reducer bindings for hosted-room advertisement, join requests, and signals.

### WebRTC

- `src/net/webrtc.ts` has `HostSession` and `ClientSession`.
- The host uses STDB/local directory signals to exchange offers/answers/ICE.
- Once established, the host uses separate data channels: reliable control, partially reliable input, best-effort snapshot deltas, and a reliable keyframe channel using wire codec v4 (32-byte header with 64-bit fencing token).
- The host remains authoritative for simulation and broadcasts snapshots to clients.
- `src/net/clockSync.ts` estimates the affine host clock from control-channel NTP timestamps. `ClientSession` paces the input ring against worker tick deadlines.
- `src/net/snapshotCodec.ts` owns shared quantized preparation, per-peer acknowledged baselines, bounded fragmentation, and atomic reconstruction. `snapshotBinary.ts` owns the reusable binary writer, ID-matched array patches, and unquantized `gameState` payloads.
- On network clients, `src/net/snapshotSmoothing.ts` buffers snapshots, adjusts the render clock for jitter and calls the game’s predictor when one is available. Solo, Host and Lab interpolate consecutive simulation ticks through `LocalSnapshotInterpolator` in `src/render/frameInterpolation.ts`.
- See [networking.md](networking.md) for wire formats, recovery limits, and timing assumptions, and [game-modules.md](game-modules.md) for the module contract.

## Simulation worker

- `src/engine/gameWorker.ts` owns the match clock, Rapier world, event queue, and checkpointed RNG.
- `EngineClient` on the main thread communicates with the worker.
- The worker keeps all game state and publishes snapshots.
- The worker publishes its next accumulator deadline in the absolute monotonic host clock. `EngineClient` caches that timing for pongs and emits timing updates to the host's phase detector. The host pushes phase changes over control so clients can reschedule pending inputs without waiting for another ping.

## Arena Classic simulation

The following systems belong to Arena Classic. Floodgate Ferry implements its rider movement and contacts in its own game module.

### Players and NPCs

- Players are stored in `players: Map<string, RuntimePlayer>`.
- `addPlayer()` creates a Rapier body, sets `team`, `hp`, `maxHp`, `statuses`, and `resources`.
- Team selection is available via `spawn.team`, `npc.team`, or default assignment.
- The local host player is placed on team `players`.
- `src/engine/playerMovement.ts` owns desired movement velocity, facing, aim fallback, strongest-slow selection, and bounded static displacement. The worker uses the displacement rule for dashes and knockback. Local input replay uses the same rule for free-aim self-dashes. The worker retains ownership of damage, target selection, dynamic bodies, and constraints.
- Player snapshots include optional `jumpHeld` state so platform input replay preserves jump edges across authoritative snapshots. Older snapshots default to an unheld jump.

### Physics and collision

- Static obstacles are created with fixed Rapier bodies.
- Projectiles and melee hit detection use distance tests and actor filtering.
- `sameTeam(owner, target)` blocks friendly-fire and same-team targeting for NPC AI.

### Resources and mechanics

- Resources are initialized from `ruleset.mechanics.resources` using `initialResources()`.
- `regenerateResources()` applies `regenPerTick` every tick.
- `modifyResource()` updates values, clamps to `[0, max]`, and creates resource combat text/effects.
- Triggers use `resourceAtLeast` and `modifyResource` for conditional mechanics.

### Healing

- Heal effects are handled by `healPlayer()`.
- `applySelfEffects()` processes `heal` effects targeting `self`.
- `applyHitEffect()` handles `heal` effects targeting `hit`.
- Healing only applies if the player is alive and the amount is positive.

## Replays

- `src/replay/archive.ts` owns an independent snapshot baseline chain, bounded retention, and validated `.beat` import/export. Each delta refers to the preceding recorded frame. Checkpoints make retained clips independently decodable after eviction. Client diagnostics can include a prediction position quantized to four bytes.
- `src/games/arenaClassic/predictor.ts` retains at most 128 future player predictions. It matches an arriving authoritative tick by input sequence and observed player life before publishing the recorded prediction or measuring correction error. Correction offsets decay separately from predicted movement.
- `src/replay/player.ts` owns seeking and playback time. It shares motion interpolation with local play in `src/render/frameInterpolation.ts`. The active client module identifies scene changes, object resets and continuous game-state fields. It restores snapshot decoders from checkpoints and publishes visual snapshots with an optional aligned prediction ghost. `CanvasRenderer` owns drawing and clearing the ghost overlay.
- `src/ui/ReplayFeature.ts` owns the recording, retained clip, file reads, download URLs, and playback controls. `src/app.ts` wires playback to the existing renderer in `replay` mode. Playback starts no engine or network session.
- See [replays.md](replays.md) for retention, file format, and debugging scope.

## Room metadata

When hosting, the room advertisement (`RoomInfo` in `src/rooms/directory.ts`) contains:

- `roomId`, `hostPeerId`: runtime-generated IDs.
- `name`: lobby room title.
- `gameId`, `gameVersion`: registered game module identity and version.
- `contentHash` identifies the validated game setup. Arena Classic also advertises its rules ID, name, hash and map bundle ID. Other games fill the legacy ID fields with the game ID and use the setup hash as `rulesetHash`.
- `playerCount`, `maxPlayers`: room capacity values.
- `transport`: always `webrtc`.
- `status`: `open`, `full`, `migrating`, or `closed`.
- `epoch?`, `fencingToken?`, `freezeTick?`, `migratingSince?`, `departedHostPeerId?`: host-migration authority state.
- `createdAt`, `lastHeartbeat`: runtime timestamps.

## Code ownership and editing

- `src/games/types.ts` and `src/games/registry.ts` define the game-module contracts and versioned registry (see [game-modules.md](game-modules.md)).
- `src/engine/rulesValidation.ts` defines the supported Arena Classic rule schema and validator ranges.
- `src/engine/protocol.ts` defines the TypeScript types for commands, events, snapshots, and Arena Classic rules.
- `src/app.ts` wires the UI, Arena rules editing, room flow, and engine lifecycle.
- `src/games/arenaClassic/` and `src/games/platformer/` own simulation, prediction, rendering, and frame sampling for their games.
- `src/rooms/spacetimeDirectory.ts` contains STDB integration and hosted-room lifecycle.
