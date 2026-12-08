# Beat Gameplay, AI & UX Roadmap

A compact architectural reference for what is already built, the next 4 vertical slices, and the design contracts for systems we are intentionally deferring.

---

## 1. Current Implemented Baseline

- **Multiplayer & Netcode:** WebRTC 4-channel transport, Codec v4 (64-bit fencing token), jitter-adaptive clock sync, bounded lag compensation, relic rollback, SpacetimeDB Maincloud room directory & split-brain-safe host migration, TURN relay (`relayOnly: true` default), and remembered player display name.
- **Game Modules:** Code-first `GameModule` cartridges (`Floodgate Ferry` default + `Arena Classic`), 144 Hz snapshot interpolation, client-side Rapier prediction, and v1/v2 `.beat` replay playback.
- **Floodgate Ferry (4-Stage Campaign):** `floodgate → bellows → pressworks → vault` — ferry dock transition fix, double jump, wall-slide/wall-jump, one-way drop-through, `swift`/`feather` pickups, Magical Quest press-to-aim/release-to-fire tether (crate grab/carry/throw, anchor zip, stunned-NPC grab/throw), dynamic pushable crates, `latch`/`pressure`/`timed`/`toggle` switches, multi-switch gates, and `walker`/`drone` NPCs with relative-speed impact safety and strict world-bounds clamping.
- **AI & Ergonomics:** Shared 16-slot Context Steering + quadratic intercept lead solver ([contextSteering.ts](../src/engine/contextSteering.ts)) wired into both Arena Classic and Platformer; vertical-deadzone steady camera (apex-safe), edge-only mouse peek, portrait horizontal framing; orientation-aware HUD layout model ([hudLayout.ts](../src/ui/hudLayout.ts)) and context-aware Controls & HUD customizer drawer ([hudCustomizer.ts](../src/ui/hudCustomizer.ts)) with Thumb/Bottom/Compact/Rail presets, on-screen drag Edit HUD mode, `platform-buttons` default touch layout, and hardened `tap-move`.

---

## 2. Reference Architecture (Systems & Contracts)

### A. 4-Layer AI Stack

```mermaid
flowchart TD
  S["1. Strategy / Intent\nFSM (simple) · BT (RPG/Boss) · Utility AI (Arena PvP)"]
  P["2. Global Pathfinding\n2D Grid A* (top-down) · Link-Graph A* (platformer/caves)"]
  L["3. Local Locomotion\n16-Slot Context Steering (pillars, cliffs, crates, bullets)"]
  A["4. Combat & Aim\nQuadratic Intercept Lead + Telegraphs"]
  S --> P --> L --> A
```

- **Keep FSMs** for mutually exclusive mechanical/physical states (doors, ferries, tether phases, stun/carry, simple 2–4 state enemies) and for the compact replicated state sent over the wire.
- **Add A\*** when geometry becomes concave/multi-level (caves, rooms, vertical shafts) — run it periodically to produce waypoints, then feed the next waypoint as the Interest vector into Context Steering.
- **Add Utility AI + Influence Maps** (from [Arena Engine Core.md](notebooklm/Arena%20Engine%20Core.md)) for multi-objective Arena modes (KotH / Relic Push).
- **Add BT + Encounter Scripts** (modeled on Dive's stateless `BT → FSM` + `(Trigger, Cond, Effects)` director) only when building multi-phase bosses or multi-ability RPG dungeons.

### B. 3-Axis Skill Interaction Contract (Beat & Dive)

Separate every skill cleanly across three orthogonal fields instead of overloading targeting mode:

| Axis | Values | Notes |
| :--- | :--- | :--- |
| **`targeting`** | `self` · `free_aim` · `ground_aoe` · `tab_target` · `multi_select` | *What* the skill selects. |
| **`activation`** | `tap_instant` · `press_aim_release` · `hold_sustain` · `charge_release` · `multi_mark_fire` | *How* the button behaves. |
| **`noTargetPolicy`** | `block_cast` · `auto_nearest` · `cast_facing` | Predictable fallback for tab-target skills when no target is selected. |

- **Block / Guard:** `targeting: 'self'` (or directional) + `activation: 'hold_sustain'` (active while held, drops on release or guard-break).
- **Multi-Select + Fire:** `targeting: 'multi_select'` + `activation: 'multi_mark_fire'` — **hold** paints up to $N$ targets on hover/drag with numbered lock-on pips; **release** fires at all locked targets (with optional desktop tap-arm → click → cast fallback).
- **Loadout editing:** Prefer **tap-skill → tap-slot** assignment over drag-and-drop on touch.

### C. Deferred / Explicitly Out of Scope Right Now

- **Vectarine (Luau runtime):** Useful only if Beat later wants sandboxed user-moddable minigames; TypeScript + Vite + Rapier WASM already owns our netcode, prediction, and PWA stack better.
- **Bend2 (`LAWS.bend`):** Compiler is explicitly experimental/early and emits untyped JS; keep using property-style Vitest checks + `ast-grep` structural rules (`tools/structural/rules/`) for enforceable invariants.
- **Dense FlyFF-style 10-button skill bars:** Reserved for future tab-target RPG cartridges; action/platformer modes keep 2–4 large thumb buttons with press-drag-aim (with Compact/Rail presets already available in the HUD customizer).

---

## 3. Next 4 Vertical Slices

### Slice 1 (In Progress): Platformer Link-Graph A\* + Cave Stage (`Caverns`)
> [!TIP]
> Highest immediate leverage — solves **both** cave-grade Tap-to-Move and smart multi-level NPCs with one small, deterministic graph module.

- **Build `src/games/platformer/navGraph.ts`:**
  - Automatically extracts walkable platform nodes and directed edges (`walk`, `drop`, `oneWayDrop`, `jump`, `doubleJump`, `bouncePad`) once per level load from `PlatformerLevel` geometry.
  - **Ceiling-clearance arc sampling:** Samples parabolic jump trajectories against `level.solids` with capsule clearance (`halfHeight = 0.69 m`) so low cave ceilings prune impossible jumps automatically.
  - **Static graph + dynamic door gating:** Tags edges crossing a door with `doorId` and evaluates `isDoorOpen(...)` inside A\*'s neighbor filter instead of rebuilding the graph when switches flip.
  - **Zero wire-state bloat:** A\* routes are transient runtime caches recomputed deterministically from `(pos, goal, switches)` on restore/host transfer, keeping `PlatformerState` and Codec v4 compact.
- **Wire into Tap-to-Move:** Add an optional game-agnostic `planNavPath` hook on `GameClientModule` (preserving `app.ts` structural isolation) so tapping anywhere in a multi-level cave follows the exact `walk → jump → doubleJump → oneWayDrop → drop` waypoint chain cleanly.
- **Wire into Platformer NPCs:** Add `'climber'` NPC capability (`NpcKind = 'walker' | 'drone' | 'climber'`) that uses Link-Graph A\* waypoints feeding Context Steering to climb ledges, hop gaps, and drop down shafts after riders.
- **Author Stage 5 (`Caverns`):** Multi-tier cave staying within v2 `campaignBounds` (`148 × 22`) — low ceilings, one-way drop shafts, bounce-pad chimney, switch-gated shortcuts, crates, and pursuing climber bots to stress-test navigation and vertical camera tracking.

### Slice 2: 3-Axis Skill Contract & E2E Alignment
- Adopt the **3-axis skill metadata** (`targeting` × `activation` × `noTargetPolicy`) on `GameSkillSlot` so Beat skills can declare `tap_instant`, `press_aim_release`, `hold_sustain`, or `multi_mark_fire` cleanly (and add a reusable hold-sustain / multi-mark gesture path in `InputController`).
- Align Playwright E2E selectors in `platformer.spec.ts` with the new collapsible `All control profiles` control drawer from commit `2c17b8c`.

### Slice 3: In-Browser Platformer Level Editor / Authoring Lab
- Visual canvas editor reusing `PlatformerLevel` & `validatePlatformerLevel()`: place/move/resize solids, one-way ledges, switches (`latch`/`pressure`/`timed`/`toggle`), multi-switch doors, crates, anchors, ferries, pickups, and NPCs.
- Live **Playtest** toggle (runs immediately in Solo or Host via the existing setup pipeline) + JSON import/export & shareable custom level configs.

### Slice 4: Tactical AI & Boss Encounter Director
- **Arena Classic:** Add **Utility AI + Threat/Control Influence Grid** (from [Arena Engine Core.md](notebooklm/Arena%20Engine%20Core.md)) + optional **2D Grid A\*** for concave/maze maps so Arena bots play smart KotH and Relic Push bank shots.
- **Platformer / Dungeon Boss Prototype:** Lightweight stateless **BT + Boss Encounter Script** (`OnHpBelow`, `OnAfter`, `OnEvent` → `Phase1`/`Phase2`) driving Context Steering for a multi-phase boss arena where players throw crates/stunned minions to break boss shields.
