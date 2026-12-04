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
  * No Three.js 3D dependency for 2D games (keep 2D rendering lean: Canvas 2D sprite atlases first, with a clean seam for an optional thin WebGL2 2D quad-batch + GLSL shader backend later).
* **New direction.** Built-in TypeScript games under `src/games/` share the transport, replay, input, and worker runtime. Each game defines how its authoritative simulation runs, how clients render its state (sprites, tilemaps, VFX), how a successor resumes it, and which movement can be predicted locally.

---

## 2. Shared Runtime Constraints

Before editing any file, respect these hard invariants:
1. **Structural lint rules (`sgconfig.yml`):** Never import `SpacetimeRoomDirectory`, `LocalRoomDirectory`, or `HttpRoomDirectory` outside `src/rooms/directoryFactory.ts`; never scatter `import.meta.env` access.
2. **Lazy Rapier WASM chunking:** Never statically value-import any module that imports `@dimforge/rapier2d-compat` from the main UI bundle (`index.js` must stay ~400–430 kB, with `rapier-*.js` in its own lazy chunk and zero Vite `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings).
3. **Worker stays 100% asset- and DOM-free:** The simulation worker never loads images, audio, Canvas, or WebGL — only collision geometry, deterministic seeded PRNG, and gameplay math, so headless Vitest soak tests and Web Workers run cleanly.
4. **Deterministic presentation timing (no `setTimeout` animations):** Never replicate sprite frame indices or particle coordinates over WebRTC, and never drive animation state transitions with wall-clock `setTimeout`. Replicate compact semantic state (`anim`, `animStartTick`, `flipX`) + monotonic discrete events (`id`, `tick`, `kind`, `x`, `y`, `actorId?`), and derive exact sprite frames / VFX progress deterministically from `(snapshot.tick - animStartTick)` or frame `dt` so pause and `.beat` replay scrubbing stay frame-accurate forward and backward.
5. **Live state, level bounds, and replay compatibility:** Keep canonical `PlayerInput` stable (`moveX`, `moveY`, `aimDx`, `aimDy`, 4 action slots). Give each built-in game an ID, a content version, a fixed quantization `worldBounds` envelope, and validated state before its first networked level. Select the matching module at join and replay import. Existing `.beat` archives identify Arena Classic implicitly.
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

/** Worker-side authoritative game module. */
export interface GameModule<TState = unknown, TConfig = Record<string, unknown>> {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly tickRate: number;
  readonly maxPlayers: number;
  /** Fixed quantization envelope shared by the host, clients, and replay. */
  readonly worldBounds: { width: number; height: number };
  readonly camera: GameCameraSpec;

  createDefaultConfig(): TConfig;
  validateConfig(raw: unknown): TConfig;
  init(ctx: GameInitContext<TConfig>): TState;
  onPlayerJoin(ctx: GameStepContext<TState>, spawn: PlayerSpawn): void;
  onPlayerLeave(ctx: GameStepContext<TState>, playerId: string): void;
  step(ctx: GameStepContext<TState>, inputs: ReadonlyMap<string, PlayerInput>, events: GameRapierEvents): void;
  readSnapshot(ctx: GameReadContext<TState>): EngineSnapshot;
  checkpointFromSnapshot(snapshot: EngineSnapshot, config: TConfig): EngineCheckpoint;
  restoreCheckpoint(ctx: GameInitContext<TConfig>, checkpoint: EngineCheckpoint, localPlayerId?: string): TState;
}

/** Client-side presentation + optional lazy predictor (zero static Rapier imports). */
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
  → M3 minimum runtime seam (EventQueue, GameModule/GameRenderer split, ClientPredictor hook, PRNG, presentation events)
  → M4 first co-op level, live handoff, replay, and SpriteAtlas presentation
  → finalize the module interface and expand M4
  → M2 shared engine feel pack (audio, coalesced pointer, hit-stop, haptics)
  → M5 game picker with the Arena Classic workbench
  → [Optional M6] thin WebGL2 2D sprite & GLSL shader backend (bloom, hit-flash, lighting, distortion)
```

Start-of-plan status:
* **Host departure in Arena Classic (`tests/host-handoff.spec.ts`):** Complete (`f3a406f`).
* **Milestone M1 (Scrolling Camera & Viewport Culling):** Complete and verified.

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

### Milestone M3 — Rapier `EventQueue` & `GameModule` / `GameRenderer` Runtime Seam *(NEXT)*
* **Goal:** Turn `src/engine/worker.ts` into a thin, Rapier-native runtime shell that dispatches to a pluggable `GameModule`, exposes Rapier `EventQueue` collision/contact-force events and a checkpointed seeded PRNG, decouples `CanvasRenderer` into a thin viewport host + pluggable `GameRenderer`, and decouples `SnapshotSmoother` via an optional per-game `ClientPredictor` seam — wrapping Arena Classic with zero regressions.
* **Owned Files:**
  * `src/games/types.ts` *(new — `GameModule`, `GameClientModule`, `GameRapierEvents`, `ActorAnimState`, `GamePresentationEvent`, `ClientPredictor`, `SeededRng`)*
  * `src/games/registry.ts` *(new — separate worker/client registries by `gameId` + version)*
  * `src/games/arenaClassic/index.ts` & `src/games/arenaClassic/render.ts` *(new — Arena Classic simulation adapter + extracted Canvas 2D drawer)*
  * `src/engine/prng.ts` *(new — `mulberry32` seeded PRNG with serializable state)*
  * [`src/engine/worker.ts`](../src/engine/worker.ts) (add `RAPIER.EventQueue(true)`, drain `drainCollisionEvents` & `drainContactForceEvents` each tick, collider-handle metadata registry, wire `seed` into PRNG + checkpoint, route `init` / `step` / `restore-checkpoint` through active `GameModule`)
  * [`src/engine/protocol.ts`](../src/engine/protocol.ts) (module ID & version, camera spec, optional `anim`/`events` presentation fields, `worldBounds`, validated module snapshot/recovery data; keep existing `.beat` archives resolving implicitly to `arena-classic`)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts) (become thin viewport/camera/culling host delegating world drawing to active `GameClientModule.render`)
  * [`src/net/snapshotSmoothing.ts`](../src/net/snapshotSmoothing.ts) (accept optional per-game `ClientPredictor` instead of hardcoding Arena Classic prediction for all games)
  * [`src/net/snapshotCodec.ts`](../src/net/snapshotCodec.ts) (use the game's fixed `worldBounds` envelope and carry recovery state in keyframes and deltas)
  * `src/games/eventQueue.test.ts` *(new — real `@dimforge/rapier2d-compat` WASM tests)*
* **Key Tasks:**
  1. Instantiate `new RAPIER.EventQueue(true)` in the worker step loop and pass `world.step(eventQueue)` + drained `GameRapierEvents` into the active `GameModule`.
  2. Add a collider-handle → entity metadata lookup helper (inspired by `dive`’s collider tagging) so game modules map Rapier handles cleanly to players, sensors, switches, moving platforms, hazards, or dynamic props.
  3. Wire `seed` from `EngineClient.init(ruleset, seed)` into `mulberry32`. Include the generator's current state for each published tick in the authoritative snapshot so a successor can construct its `EngineCheckpoint` from the last snapshot it received.
  4. Extract Arena Classic’s world drawing out of `CanvasRenderer.ts` into `src/games/arenaClassic/render.ts` behind `GameClientModule.render`, keeping `CanvasRenderer` as a game-agnostic camera/viewport host.
  5. Add optional `ActorAnimState` + bounded `GamePresentationEvent[]` ring to snapshots and verify Codec v3/v4 delta encoding and `.beat` replay round-trips.
  6. Register `arena-classic` in `src/games/registry.ts` so every existing test, replay, workbench edit, and hosted room keeps working identically.
* **Acceptance Criteria:**
  * Real Rapier2D WASM unit test verifying contact start/stop, sensor enter/exit, and contact-force threshold events fire accurately on `world.step(eventQueue)`.
  * Send a v4 keyframe to a client, acknowledge it, advance the seeded generator, and send a delta against that baseline. Record the original worker's next draws and discard the worker. Restore a fresh successor using only the client's decoded snapshot at the delta tick and assert that its next draws match.
  * Existing Vitest suite (261+ tests), structural lint, and Vite build pass with Rapier still lazy-loaded (`index-*.js` ~420 kB, zero `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings).

---

### Milestone M4 — Game Module #1: Scrolling Rapier Side-Scroller (Levels, Co-op & Sprites)
* **Goal:** Prove the code-first `GameModule` + scrolling camera + full Rapier2D + sprite/animation architecture end-to-end with a genuinely fun, multiplayer-ready side-scroller that could never be built from JSON menus.
* **First playable vertical slice:** Two players operate a sensor switch and a locked door, ride a kinematic moving platform, and reach an exit inside one fixed quantization envelope. Pass hosting from Menu while the remaining player is riding the platform. Verify the door stays open, the platform continues in the correct direction, and the remaining player can finish. Scrub the successor's exported `.beat` replay to the switch activation before handoff and the exit afterward. Exercise sudden host loss separately. Expand to additional levels after this passes.
* **Depends on:** M1 (done) and M3.
* **Owned Files:**
  * `src/assets/spriteAtlas.ts` + `src/assets/spriteAtlas.test.ts` *(new — client-only `createImageBitmap` atlas loader + deterministic tick-based clip frame resolver + clean geometric fallback when headless or loading)*
  * `src/games/platformer/` *(new directory: `index.ts`, `levels.ts`, `physics.ts`, `predictor.ts`, `render.ts`, `platformer.test.ts`)*
  * `src/games/registry.ts` (register `platformer`)
* **Core Rapier2D & Presentation Features Exercised:**
  1. **`RAPIER.KinematicCharacterController` (`world.createCharacterController(0.02)`):** Real slopes, auto-stepping stairs, snap-to-ground, wall slides, and coyote-time + jump buffering.
  2. **`EventQueue` Sensors (`setSensor(true)` + `ActiveEvents.COLLISION_EVENTS`):** Checkpoints, collectible coins/keys, locked doors/switches, bounce pads, hazards/spikes, and level exit portals.
  3. **Kinematic Moving Platforms & One-Way Ledges:** Platform carry velocity inherited cleanly when standing on a moving platform.
  4. **Deterministic Sprites & Animations (`src/assets/spriteAtlas.ts`):** Base locomotion (`idle`, `run`, `jump`, `fall`) + one-shot overlays (`dash`, `land`, `hurt`) computed deterministically from `(snapshot.tick - anim.startTick)`, parallax background layers, and particle bursts driven by `GamePresentationEvent`s (zero `setTimeout` timers; scrubs cleanly in replays).
  5. **Multiplayer, handoff, and replay:** Wire v4 carries active level ID, checkpoints, moving-platform phase, switches, collectibles, and actor `anim` state needed to resume from a client snapshot. Store the visual state and game version needed for `.beat` playback.
  6. **Multi-Level Progression:** Expand to 2–3 hand-authored TypeScript level layouts (`levels.ts`, `~120–180 m` wide scrolling stages) once Level 1 passes live handoff + replay.
* **Acceptance Criteria:**
  * Real Rapier2D WASM integration tests in `src/games/platformer/platformer.test.ts`: slope climbing, jump + landing contact event, moving platform carry, sensor checkpoint/switch/door unlock, hazard respawn at last checkpoint, and checkpoint restore parity.
  * Live two-player host handoff (Menu departure + sudden host loss) and `.beat` replay scrubbing verified on Level 1.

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
* **Goal:** Let players select and host any built-in `GameModule`, then configure it using the controls appropriate for that game.
* **Depends On:** M3, M4.
* **Owned Files:**
  * [`src/app.ts`](../src/app.ts) (game module selector + compact per-game match config knobs: level pick, difficulty/lives/friendly fire)
  * `src/ui/workbench/` remains the configuration editor specifically for Arena Classic.
  * [`docs/architecture.md`](architecture.md) (update module map to reflect `src/games/` as primary gameplay architecture)
* **Acceptance Criteria:**
  * Hosting/joining any registered `GameModule` advertises its `gameId` + `versionHash` through SpacetimeDB/Local/HTTP directories and syncs cleanly on client `welcome`.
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
