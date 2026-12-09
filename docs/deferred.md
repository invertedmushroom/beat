# Deferred Capabilities

This register records capabilities and boundaries that are intentionally outside the current build.

| Capability | Trigger to revisit | Current boundary |
| :--- | :--- | :--- |
| Shared waypoint follower for the rider and the climber | A failing route shows duplicated execution logic, or a new NPC needs platform traversal | `src/input/tapMove.ts::followPlannedPlatformWaypoints()` and `src/games/platformer/npcs.ts::stepClimber()` keep separate followers and tolerances. [Plan](plan/tap-move-navigation.md#possible-shared-waypoint-follower) |
| Manual host approval of joins | A game needs private rooms | `requestJoinHostedRoom` records the join and enforces room capacity. The host answers every admitted peer. [Contract](contracts/stdb-control-plane.md) |
| Server-side enforcement of rules or anti-cheat | Competitive play needs it | The host browser is the authority. Clients verify the advertised setup hash. No server validates gameplay. [Contract](contracts/hosted-room-protocol.md#1-scope--authority-boundary) |
| Hosting from a hidden or locked phone | — | A hidden host starts a host migration. Wake lock holds only while the page is visible. [PWA guide](guide/pwa.md#screen-wake-lock) |
| Control profile sync across devices | — | Profiles and HUD layout are local preferences stored per device capability bucket. [Controls guide](guide/controls.md) |
| Dense tab-target skill bars | A tab-target RPG game module | Action games use two to four large thumb buttons. |
| In-browser platformer level editor | Stage authoring needs browser-only editing without Tiled | Campaign stages are authored in Tiled `.tmj` maps and imported directly by Vite. [Stage authoring](../tiled/README.md) |
| User-scripted games in a sandboxed runtime (Vectarine, Luau) | Beat wants user-moddable minigames | Games are TypeScript modules compiled into the build. [Adding a game](guide/game-modules.md) |
| Formal law checking (Bend2 `LAWS.bend`) | The Bend2 compiler emits typed output | Vitest property-style checks and the [structural rules](../tools/structural/rules/) enforce invariants. |

When delivery or deferral changes a recorded scope boundary, update this register. Unbuilt work with a plan lives in [`plan/`](plan/README.md).
