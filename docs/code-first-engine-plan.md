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
* **Room Directory & Host Migration (`src/rooms/`, `spacetimedb/src/index.ts`, `src/net/hostMigration.ts`):** SpacetimeDB 2.1 control plane (published to Maincloud `beat-rooms`) with monotonic `epoch`/`fencingToken`, 5 s autonomous migration sweep, deterministic candidate election, voluntary mobile handoff, and worker checkpoint hydration.
* **Replays, Input & PWA (`src/replay/`, `src/input/`, `src/pwa/`):** Bounded `.beat` archive recording/scrubbing, multi-device input profiles (desktop/touch/pen), and offline PWA delivery.

### Authoring games in TypeScript
* Arena Classic already supports authored match kits, combat triggers and Rapier joints. A scrolling co-op level adds different authoring needs, including sensor-driven switches, moving platforms and progress shared between players. Express these behaviors in TypeScript. Keep the workbench available for editing Arena Classic.
* **Explicit Non-Goals (Do Not Build):**
  * No Monaco JSON editor (adds ~2–4 MB PWA bloat for the wrong abstraction).
  * No Tarjan SCC JSON trigger-loop validator or JSON balance linter.
  * No further investment in the old JSON arena bot AI (`seek`/`kite`/`wander`).
* **New direction.** Built-in TypeScript games under `src/games/` share the transport and worker runtime. Each game defines how clients render its state, how a successor resumes it and which movement can be predicted locally.

---

## 2. Shared runtime constraints

Before editing any file, respect these hard invariants:
1. **Structural lint rules (`sgconfig.yml`):** Never import `SpacetimeRoomDirectory`, `LocalRoomDirectory`, or `HttpRoomDirectory` outside `src/rooms/directoryFactory.ts`; never scatter `import.meta.env` access.
2. **Lazy Rapier WASM chunking:** Never statically value-import any module that imports `@dimforge/rapier2d-compat` from the main UI bundle (`index.js` must stay ~400 kB, with `rapier-*.js` in its own lazy chunk and zero Vite `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings).
3. **Live state and replay compatibility.** Keep canonical `PlayerInput` stable. Give each built-in game an ID, a content version and validated state before its first networked level. Select the matching module at join and replay import. Existing `.beat` archives identify Arena Classic implicitly. The binary codec can encode new fields, but the welcome validator, replay parser, coordinate quantizer and client predictor currently assume arena rules. Exercise those boundaries with the first level.
4. **Verification before handoff:** Every milestone must run and pass fresh after its final edit:
   ```powershell
   npm test
   npm run lint
   npm run lint:structural
   npm run test:structural
   npm run build
   ```

---

## 3. Target Module Layout & `GameModule` Contract

```text
src/
├── audio/                # [M2] Shared zero-asset procedural Web Audio synth + mute/volume pref
├── input/                # [M2] Add getCoalescedEvents() + shared haptics helper
├── render/               # [M1] Scrolling camera (viewport decoupled from world bounds) + hit-stop
├── engine/               # [M3] Thin worker runtime shell: fixed-tick loop, Rapier World + EventQueue,
│                         #      lagCompensation PoseHistoryBuffer, checkpoint dispatch
└── games/                # [M3+] Pure TypeScript game cartridges
    ├── types.ts          # GameModule, GameContext, GameConfigSchema, GameRenderHooks
    ├── registry.ts       # Built-in game catalog (by id + content version hash)
    ├── arenaClassic/     # [M3] Existing arena/relic mode wrapped behind GameModule (zero regression)
    ├── platformer/       # [M4] Game #1: Scrolling Rapier side-scroller with levels & sensors
    └── rpg/              # Optional later game: co-op scrolling dungeon/RPG
```

### Proposed `GameModule` interface

Treat this interface as a draft until the first co-op level passes the handoff test. A successor starts with its latest fully decoded authoritative snapshot. It must be able to construct the checkpoint from information already replicated at that tick, even if the previous host has disappeared. Record which fields belong in visual replays and which are needed only to resume simulation. Keep worker physics imports separate from the client module used to render a replay.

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

export interface GameModule<TState = unknown, TConfig = Record<string, unknown>> {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly tickRate: number;
  readonly maxPlayers: number;
  readonly worldBounds: { width: number; height: number };
  readonly camera: GameCameraSpec;

  createDefaultConfig(): TConfig;
  init(ctx: GameInitContext<TConfig>): TState;
  onPlayerJoin(ctx: GameStepContext<TState>, spawn: PlayerSpawn): void;
  onPlayerLeave(ctx: GameStepContext<TState>, playerId: string): void;
  step(ctx: GameStepContext<TState>, inputs: ReadonlyMap<string, PlayerInput>, events: GameRapierEvents): void;
  readSnapshot(ctx: GameReadContext<TState>): EngineSnapshot;
  checkpointFromSnapshot(snapshot: EngineSnapshot, config: TConfig): EngineCheckpoint;
  restoreCheckpoint(ctx: GameInitContext<TConfig>, checkpoint: EngineCheckpoint, localPlayerId?: string): TState;
}
```

> **Note on spatial precision for large scrolling worlds:** `quantizePosition` maps `worldBounds` into `uint16` (`65,535` steps). Up to **250 m** wide scrolling levels, precision is `<= 3.8 mm` (more than sharp enough for 2D platformers and arenas). If a future RPG exceeds ~500 m, extend `snapshotCodec.ts` with chunk/zone-relative coordinates or 24-bit positions in a dedicated follow-up.

---

## 4. Milestones and dependencies

### Dependency DAG

```text
Host departure in Arena Classic
  → M1 camera + minimum M3 runtime
  → M4 first co-op level, live handoff and replay
  → finalize the module interface and expand M4
  → M5 game picker with the Arena Classic workbench
```

Start with the hosted Menu flow. Opening Menu keeps the match live. On SpacetimeDB, an explicit departure passes authority to an eligible player and frees the previous host's seat. A suspended host retains a reconnect reservation. Local and HTTP directories offer confirmed match closure. Verify the Menu path against a running directory with a host and two clients.

The regression test in `tests/host-handoff.spec.ts` drives three independent browser sessions. Point the Vite test server at an isolated SpacetimeDB database running the workspace module, set `BEAT_TEST_STDB_HANDOFF=1`, and run `npm run test:e2e -- tests/host-handoff.spec.ts`.

Defer the M2 feel pack until the first level works. M1 and M2 both edit `CanvasRenderer.ts`, so coordinate those changes. Move game identity, configuration validation and client module selection into the early M3 work needed for the multiplayer slice.

---

### Milestone M1 — Scrolling Camera & World-Viewport Decoupling
* **Goal:** Allow worlds larger than the screen (e.g., `160 × 28 m` side-scroller or `100 × 100 m` RPG map) to scroll smoothly following the local player without breaking existing fixed-screen arenas.
* **Owned Files:**
  * [`src/render/camera.ts`](../src/render/camera.ts)
  * [`src/render/camera.test.ts`](../src/render/camera.test.ts)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts) (camera follow state + optional `GameCameraSpec` + world-space culling via `isCircleVisible` / AABB visibility check)
* **Key Tasks:**
  1. Add `CameraMode` (`'fit-world'` default preserving current behavior; `'follow-local'` using `viewportWorldHeight` so scale stays constant regardless of total world width/height).
  2. Add frame-rate-independent exponential camera follow smoothing (`1 - Math.exp(-damping * dt)`) with optional aim/velocity look-ahead and strict clamping to `worldBounds` (no void peeking past level edges).
  3. Ensure `CanvasRenderer.clientToWorld` / `worldToClient` and `PointerWorldAdapter` stay exact while scrolling.
  4. Cull off-screen obstacles, projectiles, effects, and combat texts using viewport bounds so large scrolling levels stay 60–120 FPS.
* **Acceptance Criteria:**
  * Existing `camera.test.ts` passes unchanged (`fit-world` parity).
  * New unit tests verify `follow-local` scale independence from world width, edge clamping, exponential damping independence from frame rate, and `worldToViewport`/`viewportToWorld` round-trip accuracy under scroll offsets.
  * Full repo verification suite passes.

---

### Milestone M2 — Shared Engine Feel Pack (Target 5C Platform Primitives)
* **Goal:** Add reusable, zero-asset audio, low-latency pointer ingestion, visual micro hit-stop, and progressive haptics once at the engine layer so every game module inherits them.
* **Owned Files:**
  * `src/audio/soundEngine.ts` + `src/audio/soundEngine.test.ts` *(new)*
  * `src/input/haptics.ts` *(new)*
  * [`src/input/InputController.ts`](../src/input/InputController.ts) (`getCoalescedEvents?.()`)
  * [`src/ui/preferences.ts`](../src/ui/preferences.ts) (optional `soundVolume` / `soundMuted` preference)
  * [`src/render/CanvasRenderer.ts`](../src/render/CanvasRenderer.ts) (`{ alpha: false }` context option + visual-only `triggerHitStop(ms)` freeze without touching worker clock)
* **Key Tasks:**
  1. Build `ProceduralSoundEngine` using Web Audio API (`AudioContext` lazy init + `resume()` on first user gesture, master gain/mute, polyphony voice cap e.g. `<= 12` concurrent nodes, white-noise buffer, reusable primitives: `playSweep`, `playImpact`, `playNoiseBurst`, `playChime`, plus default combat/objective presets).
  2. Wire `event.getCoalescedEvents?.()` in `InputController` pointermove handlers so 120–240 Hz touch/mouse flicks sample the sharpest vector.
  3. Add progressive `triggerHaptic('light' | 'heavy' | 'goal')` wrapper around `navigator.vibrate` (safe no-op on iOS Safari / desktop / SSR).
  4. Add visual-only `triggerHitStop(durationMs)` (clamped `<= 60 ms`) in `CanvasRenderer` triggered on heavy impacts/kills/goals without pausing network snapshots or Rapier physics.
  5. Do **not** force `desynchronized: true` on Canvas 2D (known WebKit/ANGLE flicker risk).
* **Acceptance Criteria:**
  * Unit tests for `ProceduralSoundEngine` (mock `AudioContext`: gesture unlock, mute suppression, polyphony cap, disposal) and `haptics.ts` (unsupported browser no-op).
  * Zero audio asset files added to PWA precache.
  * Full repo verification suite passes.

---

### Milestone M3 — Rapier `EventQueue` & `GameModule` Runtime Seam
* **Goal:** Turn `src/engine/worker.ts` into a thin, Rapier-native runtime shell that dispatches to a pluggable `GameModule`, exposes Rapier `EventQueue` collision/contact-force events, and wraps the current arena/relic game as the built-in `arena-classic` module with zero regressions.
* **Owned Files:**
  * `src/games/types.ts` *(new)*
  * `src/games/registry.ts` *(new)*
  * `src/games/arenaClassic/index.ts` *(new — thin adapter wrapping existing ruleset simulation)*
  * [`src/engine/worker.ts`](../src/engine/worker.ts) (add `RAPIER.EventQueue(true)`, drain collision & contact-force events each tick, route `init` / `step` / `restore-checkpoint` through active `GameModule`)
  * [`src/engine/protocol.ts`](../src/engine/protocol.ts) (module ID and version, camera hint, validated module snapshot and recovery data). Update room metadata, welcome and replay metadata together. Select Arena Classic when reading an existing archive.
  * `src/games/eventQueue.test.ts` *(new — real `@dimforge/rapier2d-compat` WASM tests)*
* **Key Tasks:**
  1. Instantiate `new RAPIER.EventQueue(true)` in the worker step loop and pass `world.step(eventQueue)` + drained `GameRapierEvents` (`drainCollisionEvents` + `drainContactForceEvents`) into the active `GameModule`.
  2. Add collider handle → metadata lookup helper (inspired by `E:\dev\spacerust\dive\`’s `user_data` entity tagging) so game modules can map Rapier collider handles cleanly to players, sensors, hazards, switches, or dynamic props.
  3. Register `arena-classic` in `src/games/registry.ts` so every existing test, replay, and hosted room keeps working seamlessly.
* **Acceptance Criteria:**
  * Real Rapier2D WASM unit test verifying contact start/stop events, sensor enter/exit events, and contact-force threshold events fire accurately on `world.step(eventQueue)`.
  * Run the existing Vitest suite, structural checks and Vite build. Verify that Rapier remains lazy-loaded.

---

### Milestone M4 — Game Module #1: Scrolling Rapier Side-Scroller (Levels + Co-op/Versus)
* **Goal:** Prove the code-first `GameModule` + scrolling camera + full Rapier2D architecture end-to-end with a genuinely fun, multiplayer-ready side-scroller that could never be built from JSON menus.
* **First playable level.** Two players operate a switch and a door, ride a moving platform, and reach an exit. Pass hosting from Menu while the remaining player is riding the platform. Verify the door stays open, the platform continues in the correct direction, the remaining player can finish, and a saved replay shows the same outcome. Exercise sudden host loss separately. Expand to additional levels after this passes.
* **Depends on M1 and the minimum M3 runtime.**
* **Owned Files:**
  * `src/games/platformer/` *(new directory: `index.ts`, `levels.ts`, `physics.ts`, `render.ts`, `platformer.test.ts`)*
  * `src/games/registry.ts` (register `platformer`)
* **Core Rapier2D Features Exercised:**
  1. **`RAPIER.KinematicCharacterController` (`world.createCharacterController(0.02)`):** Real slopes, auto-stepping stairs, snap-to-ground, wall slides, and coyote-time + jump buffering.
  2. **`EventQueue` Sensors (`ColliderDesc...setSensor(true).setActiveEvents(ActiveEvents.COLLISION_EVENTS)`):** Checkpoints, collectible coins/keys, locked doors/switches, bounce pads, hazards/spikes, and level exit goal portals.
  3. **Kinematic Moving Platforms & One-Way Ledges:** Platform carry velocity inherited cleanly when standing on a moving platform.
  4. **Multi-Level Progression:** At least 2–3 hand-authored TypeScript level layouts (`levels.ts`, `~120–180 m` wide scrolling stages) with automatic level transition on goal reach.
  5. **Multiplayer and replay.** Wire v4 must carry the active level, checkpoints, moving-platform phase, switches and collectibles needed to resume from a client snapshot. Store the visual state and game version needed for `.beat` playback.
* **Acceptance Criteria:**
  * Real Rapier2D WASM integration tests in `src/games/platformer/platformer.test.ts`: slope climbing, jump + landing contact event, moving platform carry, sensor checkpoint/switch/door unlock, hazard respawn at last checkpoint, and checkpoint restore parity.
  * Playable locally in Solo mode and across two browser tabs in Host/Client mode.

---

### Milestone M5 — Game Picker and Arena Classic Workbench
* **Goal.** Let players select and host a built-in game, then configure it using the controls appropriate for that game.
* **Depends On:** M3, M4.
* **Owned Files:**
  * [`src/app.ts`](../src/app.ts) (game module selector + compact per-game match config knobs: level pick, difficulty/lives/friendly fire)
  * `src/ui/workbench/` remains the configuration editor for Arena Classic.
  * [`docs/architecture.md`](architecture.md) (update module map to reflect `src/games/` as primary gameplay architecture)
* **Acceptance Criteria:**
  * Hosting/joining any registered `GameModule` advertises its `gameId` + `versionHash` through SpacetimeDB/Local/HTTP directories and syncs cleanly on client `welcome`.
  * Bundle size reduced or flat; all tests, lint, structural rules, and Playwright smoke tests pass.

---

## 5. Multi-Provider Handoff Checklist

When delegating a milestone (M1, M2, M3, M4, or M5) to another provider or session, pass:
1. This file (`docs/code-first-engine-plan.md`) + the specific milestone ID (e.g., `"Implement M1 from docs/code-first-engine-plan.md"`).
2. Require the provider to stay strictly within that milestone’s **Owned Files** (or document any necessary shared seam change).
3. Require fresh execution and reported output of:
   * `npm test`
   * `npm run lint`
   * `npm run lint:structural`
   * `npm run test:structural`
   * `npm run build` (verify `dist/assets/index-*.js` stays ~400 kB with no `[INEFFECTIVE_DYNAMIC_IMPORT]` warning).
