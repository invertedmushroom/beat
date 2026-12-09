# Adding a game to Beat

Games live under `src/games/`. Each game defines its rules in TypeScript, steps its simulation in a worker and draws snapshots in the browser. Beat supplies the physics world, player input, room connections and replay recorder. A game can keep its own level layouts and sprite assets alongside its code.

Floodgate Ferry is a small example to follow from setup through host handoff. Arena Classic shows how to support editable rules and predict a shared physics object. [Floodgate Ferry](../../src/games/platformer/) · [Arena Classic](../../src/games/arenaClassic/)

## Define the match setup

Give the game a `GameDescriptor<TConfig>` with an ID, version, display name, tick rate, player limit, camera and world bounds. Implement `createDefaultConfig()` and `validateConfig(raw)`. The lobby, joining clients, successor hosts and replay player use the same `{ gameId, version, config }` to identify a match. Floodgate's config selects the starting level. Its snapshot records the level the riders have actually reached. [Game interfaces](../../src/games/types.ts) · [Floodgate descriptor](../../src/games/platformer/descriptor.ts)

- Use `resolveWorldBounds(config)` to return the coordinate range for encoding positions. Keep it fixed throughout a match and reproducible from its recorded setup. Arena takes the dimensions from its rules. Floodgate v2 uses 148 × 22 m across all stages and supplies each stage's camera bounds separately.
- If players can choose between built-in setups, add `setupPicker` with a label and choices. Set `controlModes` when the game needs a particular movement or aim profile.

## Implement a simulation that can resume

Implement `init(ctx)` and `restoreCheckpoint(ctx, checkpoint, localPlayerId?)` on the worker's `GameModule`. Each returns a `GameSimulation` that accepts players and inputs and produces snapshots. The worker supplies the Rapier world, collider registry and seeded random generator. On each simulation tick it calls `beforePhysics?.()`, steps the world, then passes collision and contact-force events to `step(events)`. It publishes the game's snapshot with the tick, game ID and RNG state. [Worker loop](../../src/engine/gameWorker.ts)

Use the shared `EngineSnapshot` fields for players and other entities that fit them. The current snapshot shape also requires a match block, a `rulesetId` and entity arrays. Floodgate's `readSnapshot()` shows what to supply for an unused collection. Put game-specific state in `gameState` and validate its shape and relationships in `isSnapshotState`. The codec preserves numbers in that payload at their supplied precision. [Snapshot type](../../src/engine/protocol.ts) · [Floodgate simulation](../../src/games/platformer/index.ts) · [State validator](../../src/games/platformer/state.ts)

**Test handoff while a mechanic is active.** The promoted client has the validated setup and its last authoritative snapshot. Restore a fresh world from those, apply the same next input and compare the outcome with the uninterrupted simulation. Floodgate snapshots a lowered press and checks that it still blocks a rider on the first restored tick. Its `syncQueries()` runs a zero-duration physics step so newly restored colliders are visible to the character controller immediately. [Physics implementation](../../src/games/platformer/physics.ts) · [Restore tests](../../src/games/platformer/platformer.test.ts)

## Draw a snapshot

Implement `GameClientModule.render(ctx, camera, snapshot, options)` for the canvas. Keep the descriptor and renderer safe to import on the main thread. If a browser-side predictor uses Rapier, load the code that imports the WASM package through a dynamic `import()`. A game can start with the shared snapshot interpolation and add local prediction when a control needs an immediate response. [Arena client](../../src/games/arenaClassic/render.ts) · [Floodgate client](../../src/games/platformer/render.ts)

Add presentation behavior where the game needs it.

- **Moving scenery and sprites.** Use `options.visualTick ?? snapshot.tick` for motion between simulation ticks. Derive a sprite's frame from its clip start tick so pausing and seeking reproduce the pose. On network clients, `options.renderTick` gives the time used to draw remote players. Floodgate uses it to keep a rider aligned with a moving ferry.
- **Scene changes and resets.** `sceneForSnapshot` identifies the stage and its camera bounds. `interpolateState(base, other, towardOther)` blends continuous game fields while preserving discrete fields such as switch ticks from the base sample. Arena uses `objectiveReset` to snap a scored relic back to its starting position. [Floodgate frame sampling](../../src/games/platformer/frameSampling.ts) · [Arena frame sampling](../../src/games/arenaClassic/frameSampling.ts)
- **Sound and touch.** Emit presentation events in the simulation. Map their kinds to sound, haptics or a brief hit-stop in the client's `feedback` table. Live play consumes the cues. Replay uses the recorded events for visuals and stays silent.
- **Navigation and speech bubbles.** Implement `planNavPath` to supply tap-to-move waypoints from live snapshot state. Implement `resolveActorAnchor` and `speechBubblesForSnapshot` to float scripted or chat speech bubbles above non-player actors or ferry-aligned riders; `CanvasRenderer` handles wrapping, viewport clamping, and player chat bubbles automatically. [Speech bubbles](../../src/render/speechBubbles.ts)
- **Prediction.** Implement `createClientPredictor` to predict local movement, remote movement or shared objects. Floodgate reuses its rider simulation for local inputs. Arena also tracks predicted positions for reconciliation and the replay ghost. [Floodgate predictor](../../src/games/platformer/predictor.ts) · [Arena predictor](../../src/games/arenaClassic/predictor.ts)

For sprite atlases, name the file `*.atlas.png` and reference it with `new URL('./my-game.atlas.png?no-inline', import.meta.url).href`. The service worker caches the atlas on its first successful fetch. Draw a geometric fallback when `SpriteAtlas.draw()` returns false so a first offline launch can still show the game. [Sprite atlas](../../src/assets/spriteAtlas.ts) · [PWA delivery](pwa.md)

## Register and try the game

1. Call `registerGame(myDescriptor, createMyClient)` in the [client registry](../../src/games/registry.ts). This makes the game available in the lobby and connects its ID and version to the renderer.
2. Add `myGameModule` to the array passed to `installGameWorker` in the [worker entry point](../../src/engine/worker.ts). This connects the same ID and version to the simulation.
3. Launch Solo from the picker, then host a room and join from a second tab. Save a replay, open it from the lobby and seek across an interaction specific to the game. For a live host-transfer check, use a SpacetimeDB room with an eligible second player. [Local and cross-device setup](../../README.md#run-locally)

A shipped level ID must resolve to the same layout for its game version. Bump the version when reusing an ID for a revised layout or making an incompatible change to snapshot state or coordinate encoding. Register the older version alongside the new one for recordings you want to keep playable. The picker shows the latest version, while joins and replay imports select the requested version.

The structural checks cover concrete game imports and direct reads of game-specific state in the shared engine, networking, rendering and replay code. Register built-ins at the two entry points above. When testing a change to loading, also check the production build for a separate Rapier chunk. [Structural rules](../../tools/structural/rules/) · [Build and test commands](../../README.md#build-and-check)
