# Beat Code-First Engine & Game Modules Plan

> **Purpose:** Shared engineering roadmap for pivoting `beat` from a fixed-screen JSON rules workbench into a **code-first 2D multiplayer Rapier engine** that hosts diverse, physics-rich pure TypeScript game modules (scrolling side-scrollers with levels, co-op top-down RPGs/roguelites, physics brawlers/sports) on top of `beat`’s verified WebRTC/SpacetimeDB/replay core.
>
> **Designed for multi-provider / parallel execution:** Milestones below have explicit file ownership, dependency ordering, stable boundaries, and fresh verification commands so work can be handed off cleanly across agents or providers.

---

## 1. Strategic Direction & Rationale

### What Stays (Verified Core Platform — Do Not Rewrite)
`beat` already has a complete, tested peer-hosted multiplayer foundation:
* **Transport and codec.** Four WebRTC channels carry control, input, deltas and reliable keyframes. Live sessions use wire v4 with a 32-byte packet header and a 64-bit fencing token. The replay recorder writes v3 packets, and the reader supports saved v1–v3 recordings. [Wire format](networking.md#quantized-snapshots-and-acknowledged-baselines)
* **Timing, Prediction & Compensation (`src/net/`, `src/engine/lagCompensation.ts`):** RFC 3550 jitter-adaptive `AffineClockSync`, continuous PI-dilated `SnapshotSmoother` with shortest-arc direction interpolation, bounded lag compensation (`<= 150 ms`, respawn-generation & static LOS guards), and bounded `RelicRollbackPredictor`.
* **Room Directory & Host Migration (`src/rooms/`, `spacetimedb/src/index.ts`, `src/net/hostMigration.ts`):** SpacetimeDB 2.1 control plane (published to Maincloud `beat-rooms`) with monotonic `epoch`/`fencingToken`, 5 s autonomous migration sweep, deterministic candidate election, voluntary mobile handoff, Menu departure flow (`f3a406f`), and full worker checkpoint hydration.
* **Replays, Input & PWA (`src/replay/`, `src/input/`, `src/pwa/`):** Bounded `.beat` archive recording/scrubbing, multi-device input profiles (desktop/touch/pen), and offline PWA delivery.

### Authoring Games in TypeScript
* Arena Classic already supports authored match kits, combat triggers, and Rapier joints. A scrolling co-op level or top-down RPG adds different authoring needs: sensor-driven switches, moving platforms, slopes/one-way ledges, multi-level progression, sprites/tilemaps, and shared world state. Express these behaviors in TypeScript while keeping the workbench available for editing Arena Classic.
* **Explicit Non-Goals (Do Not Build):**
  * No Monaco JSON editor (adds ~2–4 MB PWA bloat for the wrong abstraction).
  * No Tarjan SCC JSON trigger-loop validator or JSON balance linter.
  * No further investment in the old JSON arena bot AI (`seek`/`kite`/`wander`).
  * No player-facing custom-level JSON copy/paste UI or untrusted `customLevel` wire payloads (keep level data developer-authored in `src/games/<game>/levels/` — e.g. hand-authored JSON or Tiled/LDtk exports — and defer player UGC sharing until a game earns a real visual editor).
  * No Three.js 3D dependency for 2D games (keep 2D rendering lean: Canvas 2D sprite atlases first, with a clean seam for an optional thin WebGL2 2D quad-batch + GLSL shader backend later).
* **New direction.** Built-in TypeScript games under `src/games/` share the transport, replay, input, and worker runtime. Each game defines how its authoritative simulation runs, how clients render its state (sprites, tilemaps, VFX), how a successor resumes it, and which movement can be predicted locally.
* **Data vs. behavior boundary:** TypeScript owns all **verbs/behavior** (Rapier physics, sensors, door/switch mechanics, platform carry). Each game keeps any level/map data strictly **private inside its own `src/games/<game>/` folder** (noun/layout data such as geometry, spawns, waypoints, and ID links like `"opensWhen": "bridge-switch"`, or Tiled/LDtk exports). The engine itself stays game-agnostic and only carries a small typed `{ gameId, version, config }` match setup (e.g. `{ levelId }` for built-in levels, or `Ruleset` for Arena Classic).

---

## 2. Shared Runtime Constraints

Before editing any file, respect these hard invariants:
1. **Structural lint rules (`sgconfig.yml`):** Never import `SpacetimeRoomDirectory`, `LocalRoomDirectory`, or `HttpRoomDirectory` outside `src/rooms/directoryFactory.ts`; never scatter `import.meta.env` access.
2. **Lazy Rapier WASM chunking:** Never statically value-import any module that imports `@dimforge/rapier2d-compat` from the main UI bundle (`index.js` must stay ~400–430 kB, with `rapier-*.js` in its own lazy chunk and zero Vite `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings).
3. **Worker stays 100% asset- and DOM-free:** The simulation worker never loads images, audio, Canvas, or WebGL — only collision geometry, deterministic seeded PRNG, and gameplay math, so headless Vitest soak tests and Web Workers run cleanly.
4. **Deterministic presentation timing (no `setTimeout` animations):** Never replicate sprite frame indices or particle coordinates over WebRTC, and never drive animation state transitions with wall-clock `setTimeout`. Replicate compact semantic state (`anim`, `animStartTick`, `flipX`) + monotonic discrete events (`id`, `tick`, `kind`, `x`, `y`, `actorId?`), and derive exact sprite frames / VFX progress deterministically from `(snapshot.tick - animStartTick)` or frame `dt` so pause and `.beat` replay scrubbing stay frame-accurate forward and backward.
5. **Live state and match setup.** Send the validated `{ gameId, version, config }` once on join (`welcome`), retain it for checkpoint restoration, and store it once in `.beat` metadata. The room's `contentHash` is the SHA-256 of `stableJson` of that validated setup. For built-in levels, a shipped `(gameId, version, levelId)` always resolves to the same layout. Bump the game version when revising a shipped layout under the same ID. If the required version or level is unavailable, join and replay import report which one is missing. Arena Classic keeps its `Ruleset` as config, including its existing content-pack identifier. Existing `.beat` archives identify Arena Classic implicitly. Each game uses a fixed `worldBounds` envelope and publishes changing state in snapshots. Keep canonical `PlayerInput` stable (`moveX`, `moveY`, `aimDx`, `aimDy`, four action slots).
6. **Verification before handoff:** Every milestone must run and pass fresh after its final edit:
   ```powershell
   npm test
   npm run lint
   npm run lint:structural
   npm run test:structural
   npm run build
   ```

---

## 3. Target Module Layout & Architectural Seams

```text
src/
├── assets/               # [M3/M4] Client-only SpriteAtlas cache (createImageBitmap + JSON manifests
│                         #         + geometric fallback when loading or headless; runtime-cached outside PWA core)
├── audio/                # [M2] Shared zero-asset procedural Web Audio synth + mute/volume pref
├── input/                # [M2] Add getCoalescedEvents() + shared haptics helper
├── render/               # [M1 ✓] Scrolling camera (viewport decoupled from world bounds)
│                         # [M3] Split CanvasRenderer into Viewport/Camera Host + pluggable GameRenderer
│                         # [Optional M6] Thin WebGL2 2D quad-batch + GLSL shader backend behind same GameRenderer seam
├── engine/               # [M3] Thin worker runtime shell: fixed-tick loop, Rapier World + EventQueue,
│                         #      seeded PRNG (mulberry32, checkpointed), lagCompensation, checkpoint dispatch
└── games/                # [M3+] Pure TypeScript game cartridges
    ├── types.ts          # GameModule (worker), GameClientModule (renderer + optional lazy ClientPredictor),
    │                     #   GamePresentationEvent, ActorAnimState, GameRapierEvents
    ├── registry.ts       # Built-in game catalog (by id + content version hash; worker vs. client split)
    ├── arenaClassic/     # [M3] Existing arena/relic mode wrapped behind GameModule (zero regression)
    ├── platformer/       # [M4] Game #1: Scrolling Rapier side-scroller with levels, switches, moving platforms
    └── rpg/              # Optional later game: co-op scrolling dungeon/RPG
```

### Key Seams Designed Upfront (Worker vs. Client Split)

Keep **worker simulation modules** (`@dimforge/rapier2d-compat` physics) strictly separate from **client presentation modules** (`GameRenderer`, `SpriteAtlas`, optional lazy `ClientPredictor`) so client replay playback never pulls Rapier WASM into the main bundle.

Treat these interfaces as a draft until the first M4 co-op level passes live handoff and replay verification:

```ts
export interface GameCameraSpec {
  mode: 'fit-world' | 'follow-local';
  /** World meters visible vertically when mode === 'follow-local' (e.g., 14 m). */
  viewportWorldHeight?: number;
  /** Smooth follow damping rate (1/s); 0 = rigid lock. */
  followDamping?: number;
  /** Optional look-ahead along aim/velocity in world meters. */
  lookAheadMeters?: number;
}

export interface GameRapierEvents {
  contacts: ReadonlyArray<{
    handleA: number;
    handleB: number;
    started: boolean;
    sensor: boolean;
  }>;
  contactForces: ReadonlyArray<{
    handleA: number;
    handleB: number;
    totalForceMagnitude: number;
  }>;
}

/** Replicated per-actor presentation state (no frame indices on the wire). */
export interface ActorAnimState {
  /** Base locomotion or one-shot semantic clip name (e.g. 'idle', 'run', 'jump', 'fall', 'attack'). */
  clip: string;
  /** Simulation tick when `clip` started; client computes frame index from `snapshot.tick - startTick`. */
  startTick: number;
  flipX?: boolean;
}

/** Monotonic short-lived semantic events driving client SFX, particles, overlays, and shader pulses. */
export interface GamePresentationEvent {
  id: number;
  tick: number;
  kind: string;
  x: number;
  y: number;
  actorId?: string;
  color?: string;
  scale?: number;
}

/** Deterministic seeded PRNG owned by the runtime and persisted in checkpoints. */
export interface SeededRng {
  next(): number; // [0, 1)
  state(): number;
}

/** Each worker module creates a simulation instance for one match. */
export interface GameModule<TConfig = unknown> extends GameDescriptor<TConfig> {
  init(ctx: GameInitContext<TConfig>): GameSimulation;
  restoreCheckpoint(ctx: GameInitContext<TConfig>, checkpoint: EngineCheckpoint, localPlayerId?: string): GameSimulation;
}

/** The client registry creates one instance from validated setup for live play or replay.
 * The renderer and optional lazy predictor share that setup. */
export interface GameClientModule {
  readonly id: string;
  readonly camera: GameCameraSpec;
  /** Draw world-space layers onto the active canvas; later swappable for a WebGL2 quad-batch backend. */
  render(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot, options: GameRenderOptions): void;
  /** Optional lazy-loaded local movement/physics predictor (defaults to authoritative smoothing). */
  createClientPredictor?(): Promise<ClientPredictor>;
}
```

> A 250 m wide `worldBounds` envelope gives `quantizePosition` a horizontal step of about 3.8 mm. Use one fixed envelope for the first co-op level. Subsequent levels can share it. Revisit synchronized bounds changes when an authored level exceeds that envelope.

---

## 4. Milestones and Dependencies

### Dependency DAG

```text
Host departure in Arena Classic [DONE: f3a406f]
  → M1 scrolling camera [DONE]
  → M3 minimum runtime seam (EventQueue, GameModule/GameRenderer split, ClientPredictor hook, PRNG, presentation events) [DONE]
  → M4 first co-op level, live handoff, replay, and SpriteAtlas presentation
  → finalize the module interface and expand M4
  → M2 shared engine feel pack (audio, coalesced pointer, hit-stop, haptics)
  → M5 game picker with the Arena Classic workbench
  → [Optional M6] thin WebGL2 2D sprite & GLSL shader backend (bloom, hit-flash, lighting, distortion)
```

Start-of-plan status:
* **Host departure in Arena Classic (`tests/host-handoff.spec.ts`):** Complete (`f3a406f`).
* **Milestone M1 (Scrolling Camera & Viewport Culling):** Complete and verified.
* **Milestone M3 is complete.** The worker owns the clock, world, event queue, and seeded generator. Arena Classic owns its per-match simulation. Host, client, successor, and replay select the same validated setup. The [browser worker recovery test](../tests/worker-handoff.spec.ts) terminates the original worker and compares future random draws after a successor restores an acknowledged v4 delta.
* **Launch and Menu are ready for M4a.** Solo and Host accept the selected game's setup. The [launch test](../tests/game-launch.spec.ts) exercises a second registered game while preserving an unfinished Arena draft. Opening Menu keeps the session alive and shows actions for the current role.
* **M4a is playable as Floodgate Ferry.** Choose it in the lobby for Solo or Host. The keeper latches the switch on the west ramp and a rider takes the ferry to the east beacon. One player can perform both roles. The [Rapier tests](../src/games/platformer/platformer.test.ts) cover checkpoint respawn, deck carry and v4 restoration. The [browser tests](../tests/platformer.spec.ts) exercise a Menu handoff and a renderer crash while riding, then import the successor's replay into a fresh browser and seek across the crossing. The two live cases use the same isolated SpacetimeDB setup and `BEAT_TEST_STDB_HANDOFF=1` as Arena handoff tests. Remote ferry riders are aligned at draw time via the smoother's clamped `renderTick`; generalizing carrier alignment into a `ClientPredictor` hook waits until a second moving-carrier game exists (post-M4).

* **M4b is playable as a three-stage crossing.** Either rider can take the party through a lit beacon. Bellows Gallery (124 m) uses a spring pad and a one-way switch gallery. Counterweight Works (148 m) uses spring-driven presses whose contact forces can send a rider back to their last checkpoint. Platformer v2 uses a fixed 148 × 22 m coordinate range for the whole match. V1 recordings retain the original Floodgate layout and coordinate range.
* The [multi-stage handoff test](../tests/platformer.spec.ts) passes hosting after the gallery switch opens and checks the successor's checkpoint and position. It imports the successor's replay into a fresh browser and seeks to the Floodgate and Bellows signs. Run the live cases with `BEAT_TEST_STDB_HANDOFF=1` and an isolated SpacetimeDB directory.

Defer M2 (feel pack) until the first M4 level works, because M1/M2/M3 all touch `CanvasRenderer.ts`. Move game identity, configuration validation, renderer split, and client module selection into M3 so M4 exercises the real multiplayer, handoff, and replay boundaries immediately.

---

### Milestone M1 — Scrolling Camera & World-Viewport Decoupling *(DONE)*
* **Goal:** Allow worlds larger than the screen (e.g., `160 × 28 m` side-scroller or `100 × 100 m` RPG map) to scroll smoothly following the local player without breaking existing fixed-screen arenas.
* **Owned Files:**
  * [`src/render/camera.ts`](../src/render/camera.ts)
  * [`src/render/camera.test.ts`](../src/render/camera.test.ts)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts)
* **Delivered:**
  * `CameraMode` (`'fit-world'` default; `'follow-local'` using `viewportWorldHeight`), frame-rate-independent exponential `stepCameraFollow`, `computeLookAheadTarget`, strict `worldBounds` edge clamping, `isRectVisible` + `isCircleVisible` viewport culling, negative-origin grid modulo fix, and pixel-exact `clientToWorld`/`worldToClient` while scrolled.

---

### Milestone M3 — Rapier `EventQueue` & `GameModule` / `GameRenderer` Runtime Seam *(DONE)*
* **Goal:** Turn `src/engine/worker.ts` into a thin, Rapier-native runtime shell that dispatches to a pluggable `GameModule`, exposes Rapier `EventQueue` collision/contact-force events and a checkpointed seeded PRNG, decouples `CanvasRenderer` into a thin viewport host + pluggable `GameRenderer`, and decouples `SnapshotSmoother` via an optional per-game `ClientPredictor` seam — wrapping Arena Classic with zero regressions.
* **Owned Files:**
  * `src/games/types.ts` *(new — `GameModule`, `GameClientModule`, `GameRapierEvents`, `ActorAnimState`, `GamePresentationEvent`, `ClientPredictor`, `SeededRng`)*
  * `src/games/registry.ts` *(new — worker and client registries keyed by game ID and version, sharing defaults and config validation from modules with no Rapier imports)*
  * [`src/net/messages.ts`](../src/net/messages.ts) and [`src/replay/archive.ts`](../src/replay/archive.ts) (decode the setup through the same game/version lookup and validator on join and replay import)
  * `src/games/arenaClassic/index.ts` & `src/games/arenaClassic/render.ts` *(new — Arena Classic simulation adapter + extracted Canvas 2D drawer)*
  * `src/engine/prng.ts` *(new — `mulberry32` seeded PRNG with serializable state)*
  * [`src/engine/worker.ts`](../src/engine/worker.ts) (add `RAPIER.EventQueue(true)`, drain `drainCollisionEvents` & `drainContactForceEvents` each tick, collider-handle metadata registry, wire `seed` into PRNG + checkpoint, route `init` / `step` / `restore-checkpoint` through active `GameModule`)
  * [`src/engine/protocol.ts`](../src/engine/protocol.ts) (module ID & version, camera spec, optional `anim`/`events` presentation fields, `worldBounds`, validated module snapshot/recovery data; keep existing `.beat` archives resolving implicitly to `arena-classic`)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts) (become thin viewport/camera/culling host delegating world drawing to active `GameClientModule.render`)
  * [`src/net/snapshotSmoothing.ts`](../src/net/snapshotSmoothing.ts) (accept optional per-game `ClientPredictor` instead of hardcoding Arena Classic prediction for all games)
  * [`src/net/snapshotCodec.ts`](../src/net/snapshotCodec.ts) (use the game's fixed `worldBounds` envelope and carry recovery state in keyframes and deltas)
  * `src/games/eventQueue.test.ts` *(new — real `@dimforge/rapier2d-compat` WASM tests)*
* **Key Tasks:**
  1. Allocate one event queue per match. Each tick, run the simulation's optional `beforePhysics()`, advance Rapier once, then call `step(events)` with that tick's drained contacts and contact forces. The [worker runtime](../src/engine/gameWorker.ts) owns the queue and frees it with the world.
  2. Add a collider-handle → entity metadata lookup helper (inspired by `dive`’s collider tagging) so game modules map Rapier handles cleanly to players, sensors, switches, moving platforms, hazards, or dynamic props.
  3. Wire `seed` from `EngineClient.init(ruleset, seed)` into `mulberry32`. Include the generator's current state for each published tick in the authoritative snapshot so a successor can construct its `EngineCheckpoint` from the last snapshot it received.
  4. Extract Arena Classic’s world drawing out of `CanvasRenderer.ts` into `src/games/arenaClassic/render.ts` behind `GameClientModule.render`, keeping `CanvasRenderer` as a game-agnostic camera/viewport host.
  5. Add optional `ActorAnimState` + bounded `GamePresentationEvent[]` ring to snapshots and verify Codec v3/v4 delta encoding and `.beat` replay round-trips.
  6. Register `arena-classic` in `src/games/registry.ts` behind the `{ gameId, version, config }` match-setup wrapper (dispatching validation to the selected module's `validateConfig()`, with Arena Classic keeping its existing `Ruleset` as `config`) so every existing test, replay, workbench edit, and hosted room keeps working identically.
* **Acceptance Criteria:**
  * Real Rapier2D WASM unit test verifying contact start/stop, sensor enter/exit, and contact-force threshold events fire accurately on `world.step(eventQueue)`.
  * Send a v4 keyframe to a client, acknowledge it, advance the seeded generator, and send a delta against that baseline. Record the original worker's next draws and discard the worker. Restore a fresh successor from the client's retained match setup and decoded snapshot at the delta tick. Its next draws must match.
  * Existing Vitest suite (261+ tests), structural lint, and Vite build pass with Rapier still lazy-loaded (`index-*.js` ~420 kB, zero `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings).

---

### Milestone M4 — Game Module #1: Scrolling Rapier Side-Scroller (Levels, Co-op & Sprites) *(M4a and M4b complete)*
* **Goal:** Prove the code-first `GameModule` + scrolling camera + full Rapier2D + sprite/animation architecture end-to-end with a genuinely fun, multiplayer-ready side-scroller that could never be built from JSON menus.
* **First playable vertical slice (M4a).** Two players operate a switch and a locked door, ride a moving platform, and reach the exit. Author Level 1 as developer-owned layout data inside `src/games/platformer/levels/` (`spawns`, `solids`, `switches`, `doors` with `opensWhen`, `movingPlatforms`, and `exit`) with documented origin, axes, and units (structured cleanly so Tiled/LDtk JSON exports can feed it later). A lightweight dev-time validator (`validatePlatformerLevel`) checks unique IDs, valid switch references, and that geometry stays within `worldBounds` throughout platform travel.
* **Level selection.** `PlatformerConfig` selects the starting level with `{ levelId: string }`, validated against the game version's built-in catalog. During play, the platformer uses the active level for simulation, rendering, and prediction. On handoff or replay seek, resolve the level identified by the restored tick. Add match options such as `teamLives` or `difficulty` when they have defined gameplay consequences.
* **M4a handoff.** Pass hosting from Menu while the remaining player is riding the platform. Verify the door stays open, the platform continues in the correct direction, and the remaining player can finish. Scrub the successor's replay to the switch activation before handoff and the exit afterward. Exercise sudden host loss separately.
* **Multi-level expansion (M4b).** Once Level 1 passes live handoff and replay verification, author 2–3 additional built-in levels (~120–180 m wide) exercising richer Rapier verbs (one-way ledges, slopes, bounce pads, spring ropes/tethers, contact-force hazards, checkpoints) and multi-stage progression. For progression within a match, include the active `levelId` in the live snapshot so a successor or replay resolves the exact stage at that tick.
* **Depends on:** M1 (done) and M3.
* **Owned Files:**
  * `src/assets/spriteAtlas.ts` + `src/assets/spriteAtlas.test.ts` *(new — client-only `createImageBitmap` atlas loader + deterministic tick-based clip frame resolver + clean geometric fallback when headless or loading)*
  * `src/games/platformer/` *(new directory: `index.ts`, `levelSchema.ts`, `levels/`, `physics.ts`, `predictor.ts`, `render.ts`, `platformer.test.ts`)*
  * `src/games/registry.ts` (register `platformer`)
* **Core Rapier2D & Presentation Features Exercised:**
  1. **`RAPIER.KinematicCharacterController` (`world.createCharacterController(0.02)`):** Real slopes, auto-stepping stairs, snap-to-ground, wall slides, and coyote-time + jump buffering.
  2. **`EventQueue` Sensors (`setSensor(true)` + `ActiveEvents.COLLISION_EVENTS`):** Checkpoints, collectible coins/keys, locked doors/switches, bounce pads, hazards/spikes, and level exit portals.
  3. **Kinematic Moving Platforms & One-Way Ledges:** Platform carry velocity inherited cleanly when standing on a moving platform.
  4. **Deterministic Sprites & Animations (`src/assets/spriteAtlas.ts`):** Base locomotion (`idle`, `run`, `jump`, `fall`) + one-shot overlays (`dash`, `land`, `hurt`) computed deterministically from `(snapshot.tick - anim.startTick)`, parallax background layers, and particle bursts driven by `GamePresentationEvent`s (zero `setTimeout` timers; scrubs cleanly in replays).
  5. **Multiplayer, handoff, and replay:** Match setup (`welcome`, `EngineCheckpoint`, `.beat` metadata) carries `PlatformerConfig` (`{ levelId }`) once; wire v4 snapshots carry only live state (active `levelId`, checkpoints, moving-platform phase/direction, switches, doors, collectibles, and actor `anim` state) needed to resume from a client snapshot.
* **Acceptance Criteria:**
  * Real Rapier2D WASM integration tests in `src/games/platformer/platformer.test.ts`: slope climbing, jump + landing contact event, moving platform carry, sensor checkpoint/switch/door unlock, hazard respawn at last checkpoint, `validatePlatformerLevel` bounds/reference checks across all built-in levels, and checkpoint restore parity.
  * On Level 1, exercise Menu handoff and sudden host loss. For multi-stage play, start on Level 1, advance to Level 2, and pass hosting there. The successor must resume on Level 2. Open the exported replay in a fresh browser, seek backward across the transition and then forward, and verify a landmark unique to each level.

---

### Milestone M2 — Shared Engine Feel Pack (Target 5C Platform Primitives)
* **Goal:** Add reusable, zero-asset audio, low-latency pointer ingestion, visual micro hit-stop, and progressive haptics once at the engine layer so every game module inherits them via `GamePresentationEvent`s.
* **Depends on:** M3 + M4 first playable level (so `CanvasRenderer.ts` and `GamePresentationEvent`s are stable first).
* **Owned Files:**
  * `src/audio/soundEngine.ts` + `src/audio/soundEngine.test.ts` *(new)*
  * `src/input/haptics.ts` *(new)*
  * [`src/input/InputController.ts`](../src/input/InputController.ts) (`getCoalescedEvents?.()`)
  * [`src/ui/preferences.ts`](../src/ui/preferences.ts) (optional `soundVolume` / `soundMuted` preference)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts) (`{ alpha: false }` context option + visual-only `triggerHitStop(ms)` freeze without touching worker clock)
* **Key Tasks:**
  1. Build `ProceduralSoundEngine` using Web Audio API (`AudioContext` lazy init + `resume()` on first user gesture, master gain/mute, polyphony voice cap `<= 12` concurrent nodes, white-noise buffer, reusable primitives: `playSweep`, `playImpact`, `playNoiseBurst`, `playChime`, mapped cleanly to `GamePresentationEvent`s).
  2. Wire `event.getCoalescedEvents?.()` in `InputController` pointermove handlers so 120–240 Hz touch/mouse flicks sample the sharpest vector.
  3. Add progressive `triggerHaptic('light' | 'heavy' | 'goal')` wrapper around `navigator.vibrate` (safe no-op on iOS Safari / desktop / SSR).
  4. Add visual-only `triggerHitStop(durationMs)` (clamped `<= 60 ms`) in `CanvasRenderer` triggered on heavy impacts/kills/goals without pausing network snapshots or Rapier physics.
  5. Do **not** force `desynchronized: true` on Canvas 2D (known WebKit/ANGLE flicker risk).
* **Acceptance Criteria:**
  * Unit tests for `ProceduralSoundEngine` (mock `AudioContext`: gesture unlock, mute suppression, polyphony cap, disposal) and `haptics.ts` (unsupported browser no-op).
  * Zero audio asset files added to core PWA precache.

---

### Milestone M5 — Game Picker and Arena Classic Workbench
* **Goal:** Let players select and host any built-in `GameModule`, pick its built-in level or compact match options, and keep the Arena Classic workbench scoped strictly to Arena Classic.
* **Depends On:** M3, M4.
* **Owned Files:**
  * [`src/app.ts`](../src/app.ts) (game module selector, built-in level selector for Platformer, and compact per-game config knobs only when backed by real mechanics)
  * `src/ui/workbench/` remains the configuration editor specifically for Arena Classic; generic match setup validation routes through the selected module's `validateConfig()` instead of calling `validateRuleset()` directly for every game.
  * [`docs/architecture.md`](architecture.md) (update module map to reflect `src/games/` as primary gameplay architecture)
* **Acceptance Criteria:**
  * Host and join any registered game through the SpacetimeDB, local, and HTTP directories. Match the advertised game ID, version, and `contentHash` to the validated setup in `welcome` before starting play.
  * Start any built-in Platformer level directly from the game picker in Solo or Hosted mode, switch back to Arena Classic to use the Workbench without losing state, and play exported `.beat` replays for both games from the same replay UI.
  * Bundle size stays lean; all tests, lint, structural rules, and Playwright smoke tests pass.

---

### Milestone M6 *(Optional)* — Thin WebGL2 2D Quad-Batch & GLSL Shader Layer
* **Goal:** Add GPU post-FX and per-sprite shaders (hit-flash, sprite outlines, bloom, shockwave screen distortion, dynamic 2D normal-map lighting, thousands of GPU particles) behind the existing `GameClientModule` / `SpriteAtlas` seam without pulling in Three.js or touching game logic.
* **Depends On:** M3, M4 (only build once gameplay & sprite art justify GPU FX).
* **Design Notes:**
  * Custom ~15 KB WebGL2 instanced quad batcher (`src/render/webgl2/`) sharing the exact `CameraState` and `SpriteAtlas` manifests from M1/M4, with a transparent Canvas 2D HUD overlay on top for crisp text/bars/menus.
  * Automatic fallback to Canvas 2D if WebGL2 context creation fails or is lost (`webglcontextlost`).

---

## 5. Multi-Provider Handoff Checklist

When delegating a milestone (M3, M4, M2, M5, or M6) to another provider or session, pass:
1. This file (`docs/code-first-engine-plan.md`) + the specific milestone ID (e.g., `"Implement M3 from docs/code-first-engine-plan.md"`).
2. Require the provider to stay strictly within that milestone’s **Owned Files** (or document any necessary shared seam change).
3. Require fresh execution and reported output of:
   * `npm test`
   * `npm run lint`
   * `npm run lint:structural`
   * `npm run test:structural`
   * `npm run build` (verify `dist/assets/index-*.js` stays ~400–430 kB with no `[INEFFECTIVE_DYNAMIC_IMPORT]` warning).
