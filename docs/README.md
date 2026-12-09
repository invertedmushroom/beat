# Documentation Map

- [`architecture.md`](architecture.md) — The system as implemented: execution flows, module and seam map, state authority, verification commands. Read this file first.
- [`invariants.md`](invariants.md) — Cross-cutting constraints (`@MODULE -> !INVARIANT`), rejected simplifications, and symptom-cause-fix entries.
- [`contracts/`](contracts/README.md) — Guarantees and failure behavior at subsystem seams.
- [`adr/`](adr/README.md) — Decision records for hard-to-reverse choices.
- [`guide/`](guide/) — Feature explanations and setup walkthroughs.
- [`deferred.md`](deferred.md) — Capabilities deliberately outside the current build.
- [`plan/`](plan/README.md) — Scratchpad plans and the [`deviations.md`](plan/deviations.md) log.

## Guides

| Guide | Covers |
| :--- | :--- |
| [Adding a game](guide/game-modules.md) | Descriptor, resumable simulation, renderer, registration, version bumps. |
| [Authoring platformer stages](../tiled/README.md) | Tiled project, object classes, adding a stage, `?navdebug`. |
| [Networking](guide/networking.md) | Directories, WebRTC channels, host migration, clock sync, snapshot codec, prediction. |
| [Replays](guide/replays.md) | Recording, retention limits, `.beat` file format, prediction ghost. |
| [PWA and phone setup](guide/pwa.md) | Offline caching, updates, HTTPS on a LAN phone, wake lock. |
| [Controls](guide/controls.md) | Control profiles, capability detection, local preferences. |
| [Arena Workbench](guide/workbench.md) | Match kits, experiments, draft pipeline, ability and mechanics editors. |
| [Arena room configuration](guide/room-config-guide.md) | Authoring a ruleset: arena, movement, loadout, mechanics. |
| [Arena rule semantics](guide/rules-implementation.md) | What each ruleset field does in the simulation. |
| [Arena simulation](guide/arena-simulation.md) | Tick order, projectiles, melee, statuses, resources, objectives. |

## Fact Ownership

Each fact has one maintained definition. Other documents link to that definition.

| Fact | Owner | When to update |
| :--- | :--- | :--- |
| Implementation, schemas, message types, enumerations | Code, configuration, and tests | The implementation changes. Documents link to the source file and do not copy lists out of it. |
| Implemented modules, entrypoints, flows, state ownership | [`architecture.md`](architecture.md) | A recorded responsibility, seam, flow, owner, or verification command changes. |
| Guarantees and failure or recovery behavior at a seam | [`contracts/`](contracts/README.md) | A recorded guarantee or its enforcement changes. |
| Cross-cutting constraints and load-bearing rationale | [`invariants.md`](invariants.md) | A constraint or rationale changes. When a contract or guide section owns the guarantee, index its scope and enforcement and link to the owning section. |
| Feature behavior, limits, and setup that span subsystems | The feature's page in [`guide/`](guide/) | The described behavior changes. When other modules start to depend on a limit, move that limit to a contract and link to it. |
| Decision context, alternatives, trade-offs | [`adr/`](adr/README.md) | A decision meets the ADR creation criteria. Mark superseded decisions and keep their rationale. |
| Proposed work and deferred scope | [`plan/`](plan/README.md), [`deferred.md`](deferred.md) | A plan or scope boundary changes. These documents do not define implemented behavior. |

Verify affected claims against code and tests. Report a disagreement between the implementation and a recorded guarantee. A documentation edit alone does not establish that a guarantee holds.

A document's presence does not require filling it. Create a document when its contents justify the maintenance.

## Checking the documents

```powershell
npm run lint:docs
```

The command runs [`scripts/check-markdown-links.mjs`](../scripts/check-markdown-links.mjs). The script checks every relative link, path, and heading anchor in tracked and untracked Markdown files.
